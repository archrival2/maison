// What changed, for the people who update: each entry of CHANGELOG.md with the day it was written or last changed, from
// git. An installed release knows when it was built, so an update can list the entries that are newer, also from one
// test build to the next. Without git (a source archive) an entry has only its version.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { sections } from "./version.mjs";

/** Each line's time in ms, from `git blame --line-porcelain`; lines that aren't committed yet count as `now`. */
export function lineTimes(blame, now = Date.now()) {
  const times = [];
  let hash = "";
  let at = 0;
  for (const l of blame.split("\n")) {
    if (/^[0-9a-f]{40} /.test(l)) hash = l.slice(0, 40);
    else if (l.startsWith("committer-time ")) at = Number(l.slice(15)) * 1000;
    else if (l.startsWith("\t")) times.push(/^0+$/.test(hash) ? now : at);
  }
  return times;
}

/** An entry's first sentence, on one line: what a list of changes shows. */
export function headline(text) {
  const one = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();
  return (/^.+?[.:](?=\s+[A-Z`"(|]|$)/.exec(one)?.[0] ?? one).replace(/:$/, ".");
}

/** The changelog's entries: version, when (ISO, or null) and first sentence, newest first. */
export function changesOf(changelog, times = []) {
  const known = new Set(sections(changelog).map((s) => s.version));
  const out = [];
  let version;
  let entry;
  const end = () => (entry && out.push({ version, at: entry.at ? new Date(entry.at).toISOString() : null, text: headline(entry.lines.join(" ")) }), (entry = undefined));
  changelog.split("\n").forEach((l, i) => {
    const head = /^## (\S+)/.exec(l);
    if (head) end(), (version = known.has(head[1]) ? head[1] : undefined);
    else if (!version) return;
    else if (l.startsWith("- ")) end(), (entry = { lines: [l.slice(2)], at: times[i] ?? 0 });
    else if (entry && /^  \S/.test(l)) entry.lines.push(l.trim()), (entry.at = Math.max(entry.at, times[i] ?? 0));
    else if (l.trim()) end();
  });
  end();
  return out.map((c, i) => [c, i]).sort(([a, i], [b, j]) => (b.at ?? "").localeCompare(a.at ?? "") || i - j).map(([c]) => c);
}

export function changes(root) {
  const r = spawnSync("git", ["blame", "--line-porcelain", "--", "CHANGELOG.md"], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 });
  return changesOf(fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), r.status === 0 ? lineTimes(r.stdout) : []);
}
