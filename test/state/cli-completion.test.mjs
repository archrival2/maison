// `maison completion SHELL` prints a script made from the command definitions. Each shell found on the machine
// loads it and completes a group's subcommands, a command's options, and a command's options after an argument.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, tmpDir, rmQuiet, CLI } from "../helpers.mjs";

const script = (sh) => {
  const r = spawnSync(process.execPath, [CLI, "completion", sh], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
/** The first of these on PATH that runs, or undefined. */
const find = (...names) => names.find((n) => spawnSync(n, ["--version"], { stdio: "ignore", timeout: 20_000 }).status === 0);

// What a user types, and words that must be among the completions.
const CASES = [
  [["maison", "wor"], ["worker", "workers"]],
  [["maison", "worker", ""], ["list", "forget", "join-code"]],
  [["maison", "worker", "forget", "old-pc", "--"], ["--yes", "--dry-run"]],
  [["maison", "job", "j-1", "--w"], ["--wait"]],
  [["maison", "completion", ""], ["bash", "zsh", "fish", "powershell"]],
];

test("completion: every shell's script; an unknown shell is refused", () => {
  for (const sh of ["bash", "zsh", "fish", "powershell"]) assert.match(script(sh), /maison/);
  const bad = spawnSync(process.execPath, [CLI, "completion", "tcsh"], { encoding: "utf8" });
  assert.equal(bad.status, 2);
  assert.equal(bad.stderr, "maison completion: tcsh isn't a shell it knows: bash, zsh, fish or powershell\n");
});

test("completion in bash", { skip: process.platform === "win32" || !find("bash") ? "no bash here" : false }, () => {
  const dir = tmpDir("bm-compl-");
  try {
    fs.writeFileSync(path.join(dir, "c.bash"), script("bash"));
    const lines = CASES.map(([w]) => `COMP_WORDS=(${w.map((x) => `'${x}'`).join(" ")}); COMP_CWORD=${w.length - 1}; COMPREPLY=(); _maison; echo "\${COMPREPLY[*]}"`);
    const r = spawnSync("bash", ["-c", `source c.bash\n${lines.join("\n")}`], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout.trim().split("\n");
    CASES.forEach(([w, want], i) => {
      for (const x of want) assert.ok(out[i].split(" ").includes(x), `${w.join(" ")}: ${x} not in ${out[i]}`);
    });
  } finally {
    rmQuiet(dir);
  }
});

test("completion in fish", { skip: !find("fish") ? "no fish here" : false }, () => {
  const dir = tmpDir("bm-compl-");
  try {
    fs.writeFileSync(path.join(dir, "c.fish"), script("fish"));
    const lines = CASES.map(([w]) => `complete -C '${w.join(" ")}' | string join ' '`);
    const r = spawnSync("fish", ["--no-config", "-c", `source c.fish\n${lines.join("\n")}`], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout.split("\n");
    CASES.forEach(([w, want], i) => {
      for (const x of want) assert.ok(out[i].split(/\s+/).includes(x), `${w.join(" ")}: ${x} not in ${out[i]}`);
    });
  } finally {
    rmQuiet(dir);
  }
});

const ps = find("pwsh", ...(process.platform === "win32" ? ["powershell"] : []));
test("completion in PowerShell", { skip: !ps ? "no PowerShell here" : false }, () => {
  const dir = tmpDir("bm-compl-");
  try {
    fs.writeFileSync(path.join(dir, "c.ps1"), script("powershell"));
    const lines = CASES.map(([w]) => {
      const line = w.join(" ");
      return `(TabExpansion2 -inputScript '${line}' -cursorColumn ${line.length}).CompletionMatches.CompletionText -join ' '`;
    });
    const r = spawnSync(ps, ["-NoProfile", "-NonInteractive", "-Command", `. ./c.ps1\n${lines.join("\n")}`], { cwd: dir, encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout.replace(/\r/g, "").split("\n");
    CASES.forEach(([w, want], i) => {
      for (const x of want) assert.ok(out[i].split(" ").includes(x), `${w.join(" ")}: ${x} not in ${out[i]}`);
    });
  } finally {
    rmQuiet(dir);
  }
});
