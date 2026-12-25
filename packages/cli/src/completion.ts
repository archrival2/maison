// `maison completion bash|zsh|fish|powershell`: a completion script for the shell, made from the command
// definitions (commands.ts), so a new command or option completes as soon as it is defined.
import { COMMANDS, GLOBAL_OPTIONS, TOP_LEVEL, commandDef, splitFlag, subcommandsOf, type CommandDef } from "./commands.js";

export const SHELLS = ["bash", "zsh", "fish", "powershell"] as const;
export type Shell = (typeof SHELLS)[number];

/** The options a command completes: its own, then the ones every command takes, without the hidden ones. */
function optionWords(def: CommandDef): string[] {
  const opts = (def.ownArgs ? def.options : [...def.options, ...GLOBAL_OPTIONS]).filter((o) => !o.hidden);
  return [...new Set(opts.flatMap((o) => splitFlag(o.flag)[0].filter((n) => n.startsWith("--"))).concat("--help"))];
}

/**
 * What completes after each command: "" is `maison` alone. A group gives its subcommands and its own options; a
 * command gives its options.
 */
export function completionTable(): Map<string, string[]> {
  const t = new Map<string, string[]>();
  const short = COMMANDS.flatMap((c) => c.shortForms ?? []);
  t.set("", [...TOP_LEVEL, ...short, "help", "completion"].sort());
  for (const top of TOP_LEVEL) {
    const subs = subcommandsOf(top).map((c) => c.name.split(" ")[1]!);
    const def = commandDef(top);
    t.set(top, [...new Set([...subs, ...(def ? optionWords(def) : [])])]);
  }
  for (const c of COMMANDS) if (c.name.includes(" ")) t.set(c.name, optionWords(c));
  for (const c of COMMANDS) for (const s of c.shortForms ?? []) t.set(s, optionWords(c));
  t.set("help", [...TOP_LEVEL, "--all"].sort());
  t.set("completion", [...SHELLS]);
  return t;
}

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function bash(t: Map<string, string[]>): string {
  const cases = [...t].map(([k, w]) => `    ${shQuote(k)}) words=${shQuote(w.join(" "))} ;;`).join("\n");
  return `# maison completion for bash. Add to ~/.bashrc: eval "$(maison completion bash)"
_maison_words() {
  case "$1" in
${cases}
    *) return 1 ;;
  esac
}
_maison() {
  local cur="\${COMP_WORDS[COMP_CWORD]}" key="" w i n=0 words=""
  for ((i = 1; i < COMP_CWORD && n < 2; i++)); do
    w="\${COMP_WORDS[i]}"
    [[ $w == -* ]] && break
    key="\${key:+$key }$w"
    n=$((n + 1))
  done
  _maison_words "$key" || _maison_words "\${key%% *}" || return 0
  COMPREPLY=($(compgen -W "$words" -- "$cur"))
  [[ \${#COMPREPLY[@]} -eq 0 && $cur != -* ]] && COMPREPLY=($(compgen -f -- "$cur"))
  return 0
}
complete -o default -F _maison maison
`;
}

function zsh(t: Map<string, string[]>): string {
  return `# maison completion for zsh. Add to ~/.zshrc: eval "$(maison completion zsh)"
autoload -U +X compinit && compinit
autoload -U +X bashcompinit && bashcompinit
${bash(t).split("\n").slice(1).join("\n")}`;
}

function fish(t: Map<string, string[]>): string {
  // Only a group's name is followed by a second word that picks the command.
  const groups = [...t.keys()].filter((k) => k.includes(" ")).map((k) => k.split(" ")[0]!).filter((k, i, a) => a.indexOf(k) === i);
  const lines = ["# maison completion for fish. Save as ~/.config/fish/completions/maison.fish: maison completion fish > ~/.config/fish/completions/maison.fish", "complete -c maison -f"];
  // The words typed so far, without options: what the next word completes against.
  lines.push(
    "function __maison_key",
    "  set -l w (commandline -opc)",
    "  set -e w[1]",
    "  set -l key",
    "  for x in $w",
    "    string match -q -- '-*' $x; and break",
    "    set key $key $x",
    "    test (count $key) -ge 2; and break",
    `    contains -- $x ${groups.join(" ")}; or break`,
    "  end",
    "  string join ' ' -- $key",
    "end",
  );
  for (const [k, words] of t) {
    const cond = `test "$(__maison_key)" = ${shQuote(k)}`;
    const plain = words.filter((w) => !w.startsWith("-"));
    const longs = words.filter((w) => w.startsWith("--")).map((w) => w.slice(2));
    if (plain.length) lines.push(`complete -c maison -n ${shQuote(cond)} -a ${shQuote(plain.join(" "))}`);
    for (const l of longs) lines.push(`complete -c maison -n ${shQuote(cond)} -l ${l}`);
  }
  return lines.join("\n") + "\n";
}

function powershell(t: Map<string, string[]>): string {
  const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const table = [...t].map(([k, w]) => `  ${psq(k)} = @(${w.map(psq).join(", ")})`).join("\n");
  return `# maison completion for PowerShell. Add to $PROFILE: maison completion powershell | Out-String | Invoke-Expression
$maisonWords = @{
${table}
}
Register-ArgumentCompleter -Native -CommandName maison, maison.cmd -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $typed = @($commandAst.CommandElements | Select-Object -Skip 1 | ForEach-Object { $_.ToString() })
  if ($wordToComplete -ne '' -and $typed.Count -gt 0) { $typed = @($typed | Select-Object -SkipLast 1) }
  $key = @()
  foreach ($w in $typed) { if ($w.StartsWith('-') -or $key.Count -ge 2) { break }; $key += $w }
  $words = $maisonWords[($key -join ' ')]
  if ($null -eq $words -and $key.Count -gt 0) { $words = $maisonWords[$key[0]] }
  if ($null -eq $words) { return }
  $words | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
  }
}
`;
}

export function completionScript(shell: Shell): string {
  const t = completionTable();
  return { bash, zsh, fish, powershell }[shell](t);
}
