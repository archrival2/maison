# Writing style

This page is for anyone writing Maison's help, messages or docs. It covers how to write them so a reader gets what
they need, and what `scripts/lint-prose.mjs` checks before a change goes in.

The rules apply to the README, everything in `docs/`, the CLI's help and messages, the dashboard's text, the
installer screens, MCP tool descriptions and CHANGELOG entries. Much of Maison's text is drafted with coding agents.
So the list of patterns to avoid starts from Wikipedia's "Signs of AI writing", which lists what its editors use to
spot machine-written text. The practice sections come from ProofreadNow's "10 best practices for writing and editing
technical documents" and MDN's "Creating effective technical documentation". The CLI's help, messages and
exit codes also follow the Command Line Interface Guidelines (clig.dev).

## Write like this

Say what a thing is or does, plainly: "The coordinator is the machine that hands out jobs." Use "is" and "has".

Use facts and numbers rather than claims about why something matters: "splits the suite across 4 machines, and the
result is one verdict".

Write in the present tense and to the reader: "Run `maison run` in a repository. The verdict comes first."

Show the command and its output before explaining it. Copy the output from a real run.

Keep to one idea per sentence. Short sentences are fine. Aim for 15 to 20 words; the lint warns past 30.

Repeat the right word. A "worker" in one sentence is a "worker" in the next, never a "node" or an "agent".

Stop when it's said. A section doesn't end by restating its point.

State limits plainly: "Windows has no sandbox, so untrusted repositories don't run there."

## Pages

Each page names its reader in the first line and says what they can do after reading it. Maison has three readers:
someone installing it for the first time, someone running jobs every day, and a coding agent reading tool
descriptions.

Put things in the order they happen: prerequisites, then install, then the first run, then more machines. Never
explain a step that depends on one the reader hasn't done yet.

A guide page has the same shape as the others: who it's for, before you start, steps, check it worked, and what to do
if something goes wrong.

Open with what the feature does and a real situation for it: "Split a slow test suite across your machines so it
finishes in a quarter of the time." Then how to use it, then the details, with an example after each idea.

Keep headings shallow. A heading never has a single subheading under it, and there are no fourth-level headings:
use a list. Split a section that runs past a screen or two.

Code blocks keep lines under 100 characters, so a page reads in a terminal, on GitHub and on a phone. Images have alt
text, and a recording has a text description.

## Sentences

Steps use the imperative and the active voice: "Run `maison login`. Approve the code on the dashboard's Access page."

Say who does the action: you, the coordinator or the worker. "The coordinator retries the job", or "Run `maison job`
again".

Use simple words, for readers whose first language isn't English:
"use" instead of "utilize", "start" instead of "initiate".

Replace "it", "this" or "these" with the noun when they could mean more than one thing.

Define a term or abbreviation on first use, or link to where it's defined.

Number a list when the order matters, and use bullets when it doesn't. A list always has a sentence before it that
says what the list is.

Link text says where the link goes: "see the [install guide](...)".

## What not to write

<!-- prose-ok-start: this section quotes the words and patterns the lint rejects -->
These words fail the lint outside code and quotes: additionally (starting a sentence), align with, boasts, bolster,
crucial, deep dive, delve, embark, empower, enduring, enhance, ensuring (as filler), essential, foster, garner,
groundbreaking, harness, highlight (as a verb), interplay, intricate, landscape, leverage, meticulous, nestled,
notably, pivotal, realm, renowned, robust, seamless, showcase, streamline, tapestry, testament, transformative,
underscore, unlock, unleash, valuable, vibrant, game-changer, cutting-edge, state-of-the-art, best-in-class,
powerful, effortless, elegant, comprehensive, utilize and initiate.

These constructions are the rest of what the lint looks for, or what a reviewer reads for:

- "not just X, but Y", "not only... but also", "it's not X, it's Y";
- a list of three where the content has two parts, or four;
- a trailing phrase such as ", making it easy to..." or ", ensuring...": make it a sentence with a fact, or cut it;
- "associated with" or "in connection with" where there's a real relationship to name;
- "many users find", "it is widely considered", "experts say";
- "serves as", "stands as", "functions as";
- "In summary", "Overall", "In conclusion", "Ultimately", "In short";
- leftovers from a chat: "Certainly!", "Great question", "I hope this helps", "Let me know if", "Here is a",
  "Would you like";
- a "challenges and future prospects" ending. Limits go in a plain "Known limits" list, and plans don't go in user
  docs.

Typography follows these rules:

- no em dashes (—) in prose, and no spaced en dash ( – ) or double hyphen ( -- ) used as one;
- straight quotes and apostrophes, never curly ones (‘ ’ “ ”);
- sentence case for headings: "Install a worker";
- bold only for a term being defined or a warning, and never as a "**Label:**" on every item of a list;
- no emoji;
- no horizontal rules as section dividers;
- no placeholders left in, such as "[link]", "TODO" or "2026-XX-XX";
- no internal step labels such as "(5l)" or "step 7g", and no development notes;
- no parentheses inside parentheses.
<!-- prose-ok-end -->

## How it's checked

`npm test` runs the lint on every published page and on the CLI's help and messages. Run it alone with
`node scripts/lint-prose.mjs`, or name the pages to check. It skips code blocks and inline code. The word rules skip
text in double quotes only when its sentence says it is quoting it. Words such as "the word", "called", "says",
"such as" or "instead of" say so. A quoted word of praise is still caught. Lines in code blocks may be at
most 100 characters.

Every page passes. The lint has a pending list for pages that don't pass yet: their problems are counted but don't
fail. It is empty, and must be empty at a release. A pending page that has no problems left fails until it is taken
off the list.

An exception needs a marker with a reason, and the lint lists every exception it skipped:

```md
<!-- prose-ok: the product is called "Seamless Sync" -->
<!-- prose-ok-start: a quoted log -->
...
<!-- prose-ok-end -->
```

A lint can't catch everything. Before a change goes in, a reviewer reads each changed page for claims about
significance, lists of three, filler phrases, vague attribution and a word that changes for variety.

Edit in rounds. First follow the steps and check they work. Then read it as the reader the page names. Then check
grammar and spelling, then this guide and the lint. Last, cut what isn't needed.
