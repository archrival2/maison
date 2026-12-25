# all-os-sample

A tiny Node project with two seeded bugs that only show on some operating systems, for `maison run --all-os`.
Run it with `node scripts/all-os-sample.mjs` from the Maison repository: it copies this folder into a
fresh git repository (so the bytes committed are exactly these), adds one file at a long path, and runs it on every
OS of the pool.

- **Case-sensitivity bug:** `src/index.mjs` imports `./Helper.mjs`, but the file is `src/helper.mjs`. That works on
  case-insensitive file systems (Windows, macOS by default) and fails on Linux. A macOS worker whose work folder is
  on a case-sensitive volume fails too (its `casesensitive` fact says so).
- **Line-ending bug:** `src/records.mjs` splits the committed `data/records.txt` (LF line endings) on `os.EOL`,
  which is `\r\n` on Windows, so it finds one record there instead of three.

Two tests check Maison itself and should pass everywhere: `golden.test.mjs` compares `data/expected.txt` byte for
byte (it fails on Windows if the checkout converted LF to CRLF), and `longpath.test.mjs` reads a file whose path
inside the checkout is over 200 characters (with the work folder, over 260 on Windows).
