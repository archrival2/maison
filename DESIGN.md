# Maison's design

Maison is one person's pool of computers. Its screens are plain and calm, and clear about what each machine is doing.
The logo and its yellow are the one loud thing on them. This page covers the dashboard, setup, signing in and the
installers. `brand/guide.html` covers the logo itself.

The values are in `packages/coordinator/static/tokens.css`. Change them there and here together. Page styles use the
names, never a colour or a size of their own.

## Principles

These decide when two designs both look right.

1. **Say the state in a sentence.** A page's heading is the answer: "Two jobs are running", "blender failed after 12
   s".
2. **Name things as people do.** Machine, job, project. Never slot, runway, coordinator or a name from a config file.
3. **Show what needs a person first,** then what is happening, then what happened.
4. **One line and one quiet line.** A list row is a name and one grey sentence. Details are on the page it opens.
5. **Colour means something.** Yellow is what is running, and the main button. Black is what you can press and what is
   chosen; on a dark page that is yellow too. Green and red are results, and orange needs care.

## Colour

Every colour has a light and a dark value. Text has a contrast of at least 5:1 on both backgrounds, control
outlines 3:1.

| Name | Light | Dark | For |
|---|---|---|---|
| `--page` | `#f2f2f2` | `#171717` | The page behind everything |
| `--sheet` | `#ffffff` | `#232323` | Sheets, fields and the inside of a bar |
| `--ink` | `#141414` | `#ededed` | Text |
| `--ink-2` | `#5b5b5b` | `#ababab` | The quiet line, labels |
| `--rule` | `#e2e2e2` | `#3a3a3a` | Lines between rows |
| `--edge` | `#7d7d7d` | `#858585` | Outlines of buttons and fields |
| `--accent` | `#f4c21f` | `#f4c21f` | The head of the page, the main button, what is running |
| `--accent-over` | `#ffd75a` | `#ffd75a` | The main button under the pointer |
| `--on-accent` | `#141414` | `#141414` | Text on yellow |
| `--press` | `#141414` | `#f4c21f` | Links, focus, what is chosen, the line round a yellow shape |
| `--on-press` | `#ffffff` | `#141414` | Text on what is chosen |
| `--good` | `#006c10` | `#53c556` | Passed, on, connected |
| `--warn` | `#a34700` | `#ff9f5a` | Waits for you, needs care |
| `--bad` | `#b3262a` | `#f07374` | Failed, refused |

A result always has its mark or its word as well as its colour. In the timeline the same colours are used as a light
tint with an outline, so the names stay readable.

Yellow can't be read on white. On a light page it is never text, and a yellow shape has a black line round it.

The yellow head of the page and the panel beside setup are the same in both modes, with black on them. A question that
waits for your answer is dark in both. Both use the `--night` colours.

## Type

Instrument Sans is for everything. Commands, logs and file names use the system's fixed-width font. The logo is a
drawing, not type.

| Name | Size | For |
|---|---|---|
| `--t-small` | 14 | Labels, the time axis, captions, code |
| `--t-sub` | 15 | The quiet line |
| `--t-body` | 16 | Text, buttons, names (600) |
| `--t-head` | 18 | A section's heading (600) |
| `--t-ask` | 21 | A question that waits for you (600) |
| `--t-title` | 38, 32 on a phone | The page's heading (650, set a little tighter) |

Setup and signing in are read at arm's length and one step at a time, so their text is 18 and their heading 44.
Weights are 400, 500 and 600, and 650 for the page's heading. Text runs to about 65 characters. Numbers that change
use figures of equal width.

## Space and shape

One scale of each, used on every page.

- Space comes in steps of 4: 4, 8, 12, 16, 24, 32. Sections are 44 apart (`--gap-section`).
- The dashboard's pages are 1120 wide at most, and everything aligns left.
- Controls have a corner of 8 (`--r-control`), sheets 14 (`--r-sheet`). A switch is round, a bar nearly square.
- There are no shadows. A sheet is lighter than the page, and that is enough.
- Anything you press is at least 44 high (`--hit`), except inside the timeline and in a line of text.

## Components

The pages are built from these parts, all in `base.css` and `dashboard.css`.

- Menu: Dashboard, Jobs, Sessions, Settings, the same on every page, on the yellow band with the logo. The page you
  are on is white on black.
- Sheet and rows: a white sheet with rows split by a line. A row that opens something is one link, and its name is
  underlined under the pointer.
- Buttons: one main button at most per page or form. The others are outlined. A quiet action beside a heading is an
  underlined word.
- Focus: a 2 px outline in `--press`, 3 px away. It is never removed.
- Result: a filled mark for passed and failed, an outline for running, waiting and cancelled, with the word at the
  row's end.
- Bar: 12 high, yellow in an outline, with the numbers in words beside it.
- Machines timeline: one lane per machine with its name and what it does now. It is the page's one drawing.
- Error: the first real error in words, then the file and line, on a light red sheet above everything else.
- Empty: what will be here, and the step that gets you there.
- Message: a dark strip at the bottom that says what happened, with Undo where that is possible.

## Pictures and marks

The logo's O is the only picture: large, and cut off by the bottom of the panel beside setup. The marks for results
are the only icons. There are no emoji and no decorative pictures. Pictures from jobs are shown large, with their file
name under them.

## Words

[docs/writing-style.md](docs/writing-style.md) has the rules. Buttons say what they do: "Run again", "Cancel the
render".
Times are said as people say them: "6 minutes ago", "last night at 3:17 AM". Errors say what went wrong and what to do.
