#!/usr/bin/env node
// Writes docs/cli.md, the command reference, from the CLI's command definitions (packages/cli/src/commands.ts), the
// same ones `maison help` prints. Run it after changing a command, after `npm run build`:
//
//   node scripts/gen-cli-docs.mjs           write docs/cli.md
//   node scripts/gen-cli-docs.mjs --check   exit 1 if docs/cli.md is out of date
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { COMMANDS, GROUPS, EXIT_CODES, GLOBAL_OPTIONS } = await import(new URL("../packages/cli/dist/commands.js", import.meta.url).href);
const { optionDesc, groupRows } = await import(new URL("../packages/cli/dist/help.js", import.meta.url).href);

const sentence = (s) => `${s[0].toUpperCase()}${s.slice(1)}${/[.?]$/.test(s) ? "" : "."}`;
const anchor = (name) => `maison-${name.replace(/ /g, "-")}`;
const code = (lines) => ["```sh", ...lines, "```"];

export function cliReference() {
  const out = [
    "# Command reference",
    "",
    "This page is for anyone using the `maison` command. It lists every command, with the same text as",
    "`maison COMMAND --help`, because both come from one definition. `maison` with no arguments shows the commands",
    "most people need.",
    "",
    "## Exit codes",
    "",
    "Every command exits with one of these. A command lists its own only when they say more.",
    "",
    ...EXIT_CODES.map(([c, w]) => `- ${c}: ${w}`),
    "",
    "## Options for every command",
    "",
    "Every command takes these, except the few that pass their arguments on to another program:",
    "",
    ...GLOBAL_OPTIONS.filter((o) => !o.hidden).map((o) => `- \`${o.flag}\`: ${optionDesc(o, (v) => `\`${v}\``)}`),
  ];
  for (const g of GROUPS) {
    const defs = COMMANDS.filter((c) => c.group === g);
    out.push("", `## ${g}`, "", "The commands in this group:", "", ...groupRows(g).map((r) => `- [maison ${r.name}](#${anchor(r.def.name)}): ${r.summary}`));
    for (const d of defs) {
      const shown = d.options.filter((o) => !o.hidden);
      const opts = (list) => list.map((o) => `- \`${o.flag}\`: ${optionDesc(o, (v) => `\`${v}\``)}`);
      out.push("", `### maison ${d.name}`, "", sentence(d.summary), "", ...code(d.usage));
      out.push("", "Examples:", "", ...code(d.examples.flatMap(([c, w]) => [`# ${w}`, c])));
      const common = shown.filter((o) => !o.advanced);
      const advanced = shown.filter((o) => o.advanced);
      if (common.length) out.push("", "Options:", "", ...opts(common));
      if (advanced.length) out.push("", "Advanced options:", "", ...opts(advanced));
      for (const n of d.notes ?? []) out.push("", n);
      if (d.exitCodes?.length) out.push("", "Exit codes:", "", ...d.exitCodes.map(([c, w]) => `- ${c}: ${w}`));
      const old = (d.aliases ?? []).filter((a) => !a.startsWith("maison-"));
      if (old.length) out.push("", `Formerly ${old.map((a) => `\`maison ${a}\``).join(" and ")}, which still works until the next release.`);
      if (d.shortForms?.length) out.push("", `Also ${d.shortForms.map((a) => `\`maison ${a}\``).join(" and ")}.`);
      const links = [...(d.seeAlso ?? []).filter((s) => !s.startsWith("docs/")), ...[d.docs, ...(d.seeAlso ?? [])].filter((s) => s?.startsWith("docs/"))];
      const uniq = [...new Set(links)];
      if (uniq.length) out.push("", `See also: ${uniq.map((s) => (s.startsWith("docs/") ? `[${s.slice(5)}](${s.slice(5)})` : `\`${s}\``)).join(", ")}.`);
    }
  }
  return out.join("\n") + "\n";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = path.join(root, "docs", "cli.md");
  const want = cliReference();
  if (process.argv.includes("--check")) {
    const have = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (have !== want) {
      console.error("docs/cli.md is out of date: run npm run build, then node scripts/gen-cli-docs.mjs");
      process.exit(1);
    }
  } else {
    fs.writeFileSync(file, want);
    console.log(`wrote ${path.relative(root, file)}`);
  }
}
