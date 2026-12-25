// The help layout every command shares: a one-line summary, usage, 2 to 4 examples, options (common first, then
// "Advanced"), notes, exit codes, see also. Wrapped to the terminal's width, or 80 when output isn't a terminal.
import { COMMANDS, OVERVIEW, GROUPS, GLOBAL_OPTIONS, EXIT_CODES, PROGRAM_COMMANDS, splitFlag, type Group, commandDef, subcommandsOf, type CommandDef, type OptionDef, type Program } from "./commands.js";
import { buildInfo } from "./version.js";

/** The terminal's width, or 80 when output isn't a terminal. */
export function termWidth(stream: { isTTY?: boolean; columns?: number } = process.stdout): number {
  return stream.isTTY && stream.columns ? Math.max(40, Math.min(stream.columns, 120)) : 80;
}

/** The words of a command, which wrapping keeps on one line: maison, its subcommand words, and its flags. */
const COMMAND_WORDS = new Set([
  ...COMMANDS.flatMap((c) => c.name.split(" ")),
  "prereqs", "discover", "trust", "join", "folders", "service", "status", "uninstall", "claude", "codex", "copilot", "grok", "antigravity", "qwen", "kimi", "opencode", "STEP", "AGENT", "key",
]);
function keepCommands(text: string): string {
  // The head, then the words after it on that line; the loop below decides how many belong to the command.
  return text.replace(/\b(maison(?:-[a-z]+)?|winget install|brew install|sudo [a-z-]+)((?: \S+)*)/g, (_whole, head: string, rest: string) => {
    const words = rest.split(" ").slice(1);
    let n = 0;
    while (n < words.length && (COMMAND_WORDS.has(words[n]!) || /^--?[a-z]/.test(words[n]!) || (n > 0 && /^--?[a-z]/.test(words[n - 1]!) && /^[A-Z][A-Z_|]*$/.test(words[n]!)))) n++;
    if (/^(winget|brew) install$/.test(head) && words.length) n = Math.max(n, 1);
    const kept = [head.replace(/ /g, " "), ...words.slice(0, n)].join(" ");
    return [kept, ...words.slice(n)].join(" ");
  });
}

/** Wrap `text` to `width`; continuation lines get `indent` spaces (an option's description lines up under itself). */
export function wrap(text: string, width: number, indent = 0): string {
  return wrapWords(keepCommands(text), width, indent).replace(/ /g, " ");
}

function wrapWords(text: string, width: number, indent = 0): string {
  // A line that fits is left as it is, so aligned columns keep their spacing; a long one breaks at spaces.
  const out: string[] = [];
  for (const para of text.split("\n")) {
    if (para.length <= width) {
      out.push(para);
      continue;
    }
    // The first `indent` characters (an option and its padding) are kept as they are; the rest wraps under them.
    const keep = indent && para.length > indent && para[indent - 1] === " " ? para.slice(0, indent) : (/^\s*/.exec(para)![0]);
    const hang = indent || keep.length;
    let line = keep;
    let fresh = true; // nothing after the kept part yet: the next word follows it directly
    for (const word of para.slice(keep.length).trim().split(/ +/)) {
      if (!fresh && (line + " " + word).length > width) {
        out.push(line);
        line = " ".repeat(hang) + word;
      } else line = fresh ? line + word : `${line} ${word}`;
      fresh = false;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** Options, one per line, aligned; a long flag puts its description on the next line. */
/**
 * An option's description, with one rule for full stops: a single fragment has none, and a description of more
 * than one sentence ends each with one. Fixed values follow as "One of:" (or "Any of:" for a list).
 */
export function optionDesc(o: OptionDef, value: (v: string) => string = (v) => v): string {
  let d = o.desc.trim();
  const values = o.values?.length && !d.includes(o.values[0]!) ? `${o.list ? "Any" : "One"} of: ${o.values.map(value).join(", ")}` : "";
  if (values) d = `${d.replace(/\.$/, "")}. ${values}`;
  const several = /[.?] +[A-Z`]/.test(d);
  return several ? d.replace(/[.]?$/, ".") : d.replace(/\.$/, "");
}

/**
 * The rows of a group, for help --all and docs/cli.md: its commands, and the short forms the overview lists in it
 * (workers in Start here, for worker list in The pool).
 */
export function groupRows(g: Group): { name: string; summary: string; def: CommandDef }[] {
  // The overview's commands first, in its order; then the rest of the group.
  const listed = OVERVIEW.find(([og]) => og === g)?.[1] ?? [];
  const rows: { name: string; summary: string; def: CommandDef }[] = [];
  for (const n of listed) {
    const def = commandDef(n) ?? COMMANDS.find((c) => c.shortForms?.includes(n));
    if (def) rows.push({ name: n, summary: def.summary, def });
  }
  for (const def of COMMANDS) if (def.group === g && !rows.some((r) => r.def === def)) rows.push({ name: def.name, summary: def.summary, def });
  return rows;
}

export function optionLines(opts: readonly OptionDef[], width: number): string[] {
  if (!opts.length) return [];
  const col = Math.min(26, Math.max(...opts.map((o) => o.flag.length)) + 4);
  const desc = (o: OptionDef) => optionDesc(o);
  return opts.map((o) => (o.flag.length + 4 > col ? `  ${o.flag}\n${wrap(" ".repeat(col) + desc(o), width, col)}` : wrap(`  ${o.flag.padEnd(col - 2)}${desc(o)}`, width, col)));
}

/** Examples side by side when every one fits, otherwise each explanation under its command. */
export function exampleLines(examples: readonly (readonly [string, string])[], width: number): string[] {
  const ex = Math.min(60, Math.max(...examples.map(([c]) => c.length)) + 2);
  return examples.every(([c, w]) => c.length + 2 <= ex && 2 + ex + w.length <= width)
    ? examples.map(([c, w]) => `  ${c.padEnd(ex)}${w}`)
    : examples.flatMap(([c, w]) => [`  ${c}`, wrap(`      ${w}`, width)]);
}

/** A two-column list: names, then what each is. */
function table(rows: readonly (readonly [string, string])[], width: number, indent = 2, col = Math.max(...rows.map(([n]) => n.length)) + 3): string[] {
  return rows.map(([n, d]) => wrap(`${" ".repeat(indent)}${n.padEnd(col)}${d}`, width, indent + col));
}

/** One command's help, in the template. A group with no action of its own lists its subcommands. */
export function commandHelp(def: CommandDef, width = termWidth()): string {
  const subs = subcommandsOf(def.name).filter((s) => s.name.split(" ").length === def.name.split(" ").length + 1);
  const shown = def.options.filter((o) => !o.hidden);
  const common = shown.filter((o) => !o.advanced);
  const advanced = shown.filter((o) => o.advanced);
  const seeAlso = [...(def.seeAlso ?? []), ...(def.docs && !def.seeAlso?.includes(def.docs) ? [def.docs] : [])];
  return [
    wrap(`maison ${def.name}: ${def.summary}`, width),
    "",
    "Usage:",
    ...def.usage.map((u) => wrap(`  ${u}`, width, 4)),
    ...(subs.length ? ["", "Commands:", ...table(subs.map((s) => [s.name.split(" ").at(-1)!, s.summary]), width)] : []),
    "",
    "Examples:",
    ...exampleLines(def.examples, width),
    ...(common.length ? ["", "Options:", ...optionLines(common, width)] : []),
    ...(advanced.length ? ["", "Advanced:", ...optionLines(advanced, width)] : []),
    ...(def.notes?.length ? ["", ...def.notes.map((n) => wrap(n, width))] : []),
    ...(def.exitCodes?.length ? ["", "Exit codes:", ...def.exitCodes.map(([c, w]) => wrap(`  ${c}  ${w}`, width, 5))] : []),
    ...(subs.length ? ["", wrap(`Run maison ${def.name} COMMAND --help for a command's options.`, width)] : []),
    ...(!subs.length && !def.ownArgs ? ["", wrap("Every command also takes -v, -q, --no-color and --no-input: maison help --all says what they do.", width)] : []),
    ...(seeAlso.length ? ["", wrap(`See also: ${seeAlso.join(", ")}`, width)] : []),
  ].join("\n");
}

const summaryOf = (top: string) => (top === "workers" ? commandDef("worker list")! : commandDef(top))?.summary ?? "";

/** `maison` with no arguments: the overview, about 30 lines. */
export function overview(width = termWidth()): string {
  const col = Math.max(...OVERVIEW.flatMap(([, names]) => names.map((n) => n.length))) + 3;
  return [
    "maison: build, test and render on your own machines",
    "",
    "Usage: maison COMMAND [options]",
    ...OVERVIEW.flatMap(([group, names]) => ["", group, ...table(names.map((n) => [n, summaryOf(n)]), width, 2, col)]),
    "",
    wrap("maison COMMAND --help: a command's options. maison help --all: every command.", width),
  ].join("\n");
}

/** `maison help --all`: every command, by group, with the plumbing. */
export function allHelp(width = termWidth()): string {
  const out = ["maison: every command", "", "Usage: maison COMMAND [options]"];
  for (const g of GROUPS) out.push("", g, ...table(groupRows(g).map((r) => [r.name, r.summary]), width));
  out.push("", "Options for every command", ...optionLines(GLOBAL_OPTIONS, width));
  out.push("", "Exit codes, for every command", ...EXIT_CODES.map(([c, w]) => wrap(`  ${c}  ${w}`, width, 5)));
  out.push("", wrap("Run maison COMMAND --help for a command's options. MAISON_URL sets the coordinator's address, and MAISON_TOKEN_FILE a file with the key.", width));
  return out.join("\n");
}

/** The closest of `choices` to `word` when it's a likely typo (edit distance at most 2, or a unique prefix). */
export function didYouMean(word: string, choices: readonly string[]): string | undefined {
  const w = word.toLowerCase();
  const prefix = choices.filter((c) => c.startsWith(w));
  if (w.length >= 2 && prefix.length === 1) return prefix[0];
  const dist = (a: string, b: string) => {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0]![j] = j;
    for (let i = 1; i <= a.length; i++)
      for (let j = 1; j <= b.length; j++)
        d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1), i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1] ? d[i - 2]![j - 2]! + 1 : Infinity);
    return d[a.length]![b.length]!;
  };
  const best = choices.map((c) => [c, dist(w, c)] as const).sort((x, y) => x[1] - y[1])[0];
  return best && best[1] <= Math.min(2, Math.max(1, Math.floor(w.length / 3))) ? best[0] : undefined;
}

/**
 * A program's arguments, checked before it does anything: --help prints the command's help, --version the
 * version, and a word that isn't one of its commands is refused, so a typo never starts a coordinator or a worker.
 * `extra` are commands the CLI runs that aren't typed (worker move-data, worker gpus). Returns what to print and the
 * exit code, or undefined to go on.
 */
export function programCheck(p: Program, args: readonly string[], extra: readonly string[] = []): { text: string; code: 0 | 2 } | undefined {
  const isHelp = (a: string | undefined) => a === "--help" || a === "-h";
  const word = args[0];
  if (word === undefined) return undefined;
  if (isHelp(word)) return { text: commandHelp(commandDef(p)!), code: 0 };
  if (word === "--version") {
    const b = buildInfo();
    return { text: `maison-${p} ${b.version} (${String(b.commit).slice(0, 12)}), node ${process.versions.node}`, code: 0 };
  }
  if (word.startsWith("-")) return { text: `maison ${p}: unknown option ${word}. Run maison ${p} --help for the options.`, code: 2 };
  const sub = args[1] && !args[1].startsWith("-") ? commandDef(`${p} ${word} ${args[1]}`) : undefined;
  const def = sub ?? commandDef(`${p} ${word}`);
  if (!def && !extra.includes(word)) {
    const like = didYouMean(word, PROGRAM_COMMANDS[p].filter((c) => !c.startsWith("-")));
    return { text: `maison ${p}: ${word} isn't a command.${like ? ` Did you mean maison ${p} ${like}?` : ""} Run maison ${p} --help for the list.`, code: 2 };
  }
  const rest = args.slice(sub ? 2 : 1);
  if (def && rest.some(isHelp)) return { text: commandHelp(def), code: 0 };
  // Every option against the definition, before anything starts: a mistyped one must never start a worker or a
  // coordinator on live data.
  if (def) {
    const known = new Map<string, boolean>();
    for (const o of def.options) {
      const [names, arg] = splitFlag(o.flag);
      for (const n of names) known.set(n, !!arg);
    }
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--") break;
      if (!a.startsWith("-") || a === "-") continue;
      const name = a.split("=")[0]!;
      if (!known.has(name)) return { text: `maison ${def.name}: unknown option ${a}. Run maison ${def.name} --help for the options.`, code: 2 };
      if (known.get(name) && !a.includes("=")) {
        if (rest[i + 1] === undefined) return { text: `maison ${def.name}: ${a} needs a value. Run maison ${def.name} --help for the options.`, code: 2 };
        i++;
      }
    }
  }
  return undefined;
}
