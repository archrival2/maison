// What an agent did, asks for and changed, in words: the session page's text, made from the events and the diff that
// its machine sends. No page in here, so tests can call it. What it returns is data and is only ever shown as text.

export const NAMES = { claude: "Claude Code", codex: "Codex", copilot: "Copilot" };
export const many = (n, unit) => `${n} ${unit}${n === 1 ? "" : "s"}`;
export const base = (p) => String(p ?? "").split(/[\\/]/).filter(Boolean).pop() ?? String(p ?? "");

const parse = (text) => {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? v : undefined;
  } catch {
    return undefined;
  }
};
/** A text field of a tool's input, also when the input was cut short and no longer parses. */
function field(text, names) {
  const o = parse(text);
  for (const n of names) {
    if (o) {
      const v = Array.isArray(o[n]) ? o[n].join(" ") : o[n];
      if (typeof v === "string" && v) return v;
      continue;
    }
    const m = text.match(new RegExp(`"${n}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`));
    if (m) return parse(`["${m[1]}"]`)?.[0] ?? m[1];
  }
  return undefined;
}
const KINDS = [
  ["read", /^(read|view|read_file|open|cat)$/i],
  ["search", /^(grep|glob|search|rg|find|ls)$/i],
  ["run", /^(bash|shell|exec_command|local_shell_call|powershell|run)$/i],
  ["edit", /^(write|edit|multiedit|notebookedit|create|apply_patch|str_replace)$/i],
];
/** A path as the project has it: the copy a session works in is left off. */
const short = (p, cwd) => (cwd && p.startsWith(cwd) ? p.slice(cwd.length).replace(/^[\\/]+/, "") || "." : p);

/** One tool event: what kind of step it is and what it was about; undefined for one that says nothing. */
export function step(text, cwd = "") {
  if (text === "(tool result)") return undefined;
  if (text.startsWith("result: ")) return { kind: "output", text: text.slice(8) };
  if (text.startsWith("$ ")) {
    const [first, ...rest] = text.slice(2).split("\n");
    return { kind: "run", text: first, ...(rest.length ? { output: rest.join("\n") } : {}) };
  }
  const edited = text.match(/^edited (.*?)(?: \((\w*)\))?$/s);
  if (edited) return { kind: "edit", text: edited[1].split(", ").map((p) => short(p, cwd)).join(", ") };
  const call = text.match(/^([\w-]+):? (\{.*)$/s);
  if (call) {
    const kind = KINDS.find(([, re]) => re.test(call[1]))?.[0] ?? "other";
    const about = field(call[2], kind === "run" ? ["command", "cmd"] : kind === "search" ? ["pattern", "query", "path"] : ["file_path", "path", "filePath", "notebook_path"]);
    return { kind, text: about === undefined ? `${call[1]} ${call[2]}` : kind === "run" ? about : kind === "other" ? `${call[1]} ${short(about, cwd)}` : short(about, cwd) };
  }
  return { kind: "other", text: text.replace(/ \((pending|in_progress|completed|failed)\)$/, "") };
}

/** "Read 5 files, ran 2 commands" for a run of steps. */
export function summary(steps) {
  const of = (k) => steps.filter((s) => s.kind === k);
  const files = (k) => new Set(of(k).flatMap((s) => (k === "edit" ? s.text.split(", ") : [s.text]))).size;
  const parts = [
    files("read") && `read ${many(files("read"), "file")}`,
    of("search").length && (of("search").length === 1 ? "searched once" : `searched ${of("search").length} times`),
    of("run").length && `ran ${many(of("run").length, "command")}`,
    files("edit") && `changed ${many(files("edit"), "file")}`,
    of("other").length && (steps.some((s) => s.kind !== "other" && s.kind !== "output") ? many(of("other").length, "other step") : many(of("other").length, "step")),
  ].filter(Boolean);
  const t = parts.join(", ") || "result";
  return t[0].toUpperCase() + t.slice(1);
}
export const VERBS = { read: "Read", search: "Searched for", run: "Ran", edit: "Changed", other: "" };

/**
 * What an approval is about: a title, the exact thing asked for, and a note. `cut` says that only its start is here,
 * which whoever allows it has to know.
 */
export function asks(agent, text, detail = "", cwd = "") {
  const what = text.replace(/^\w+ asks: /, "");
  const who = NAMES[agent] ?? agent;
  const cut = /…$/.test(detail) || (/…$/.test(what) && what.length > 200);
  if (/^run: /.test(what)) {
    const note = detail.split("; ").filter((x) => x && x !== `in ${cwd}`).join("; ");
    return { title: `${who} wants to run a command`, code: what.slice(5), note, cut };
  }
  if (what === "edit files" || what === "apply a patch") return { title: `${who} wants to change files`, code: (cwd ? detail.replaceAll(`${cwd}/`, "").replaceAll(`${cwd}\\`, "") : detail) || undefined, note: detail ? "" : "The files aren't listed.", cut };
  const kind = KINDS.find(([, re]) => re.test(what))?.[0];
  const input = parse(detail);
  if (kind === "run" && typeof input?.command === "string") {
    // Such as one that asks to run it outside Claude Code's own sandbox.
    const note = Object.entries(input).filter(([k]) => k !== "command" && k !== "description").map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("; ");
    return { title: `${who} wants to run a command`, code: input.command, ...(note ? { note } : {}), cut };
  }
  if (kind === "edit" && typeof input?.file_path === "string") {
    const lines = (t, sign) => String(t).split("\n").map((l) => `${sign} ${l}`).join("\n");
    const edits = Array.isArray(input.edits) ? input.edits : typeof input.old_string === "string" ? [input] : undefined;
    const body = edits ? edits.map((e) => `${lines(e.old_string ?? "", "-")}\n${lines(e.new_string ?? "", "+")}`).join("\n\n") : typeof input.content === "string" ? input.content : detail;
    return { title: `${who} wants to ${edits ? "change" : "write"} ${short(input.file_path, cwd)}`, code: `${body}${input.replace_all ? "\n\n(everywhere in the file)" : ""}`, cut };
  }
  const title = kind === "run" ? `${who} wants to run a command` : kind === "edit" ? `${who} wants to change a file` : /^\w+$/.test(what) ? `${who} wants to use ${what}` : `${who} needs your approval`;
  const code = [/^\w+$/.test(what) ? "" : what, typeof input?.command === "string" && Object.keys(input).length === 1 ? input.command : input ? JSON.stringify(input, null, 2) : detail].filter(Boolean).join("\n\n");
  return { title, code: code || undefined, cut };
}

/** Why a session ended, in a sentence; "" when there's nothing to add to its state. */
export function whyEnded(stopped = "") {
  const over = stopped.match(/^over its (\w+) budget \((.*)\)$/);
  if (over) return `Reached its limit of ${{ turn: many(Number(over[2]), "turn"), time: many(parseFloat(over[2]), "minute"), token: `${over[2]} tokens`, cost: over[2], credit: `${over[2]} credits` }[over[1]] ?? over[2]}.`;
  if (stopped === "stopped from the dashboard" || stopped === "the agent ended the session") return "";
  // The machine, or the pool, ended it. (An error of the agent stays as it is.)
  return /^Maison was |^the helper /.test(stopped) ? `${stopped[0].toUpperCase()}${stopped.slice(1)}. You can continue it.` : stopped;
}
/** A session's state: words, and how loud they are. */
export function stateOf(s) {
  if (s.status === "approval") return ["Needs your answer", "wait"];
  if (s.status === "waiting") return ["Your turn", "wait"];
  if (s.status === "working") return ["Working", "work"];
  if (s.status === "starting") return ["Starting", "work"];
  if (s.status === "failed") return /^over its /.test(s.stopped ?? "") ? ["Stopped at its limit", "bad"] : ["Failed", "bad"];
  if (s.status === "stopped") return [!s.stopped || s.stopped === "the agent ended the session" ? "Finished" : "Ended", ""];
  return { active: ["Working", "work"], waiting: ["Your turn", "wait"], finished: ["Finished", ""] }[s.state] ?? ["Closed", ""];
}
/** A status or decision event as a line in the conversation; undefined for one the page shows in another way. */
export function noteOf(e, asked = "") {
  if (e.decision) {
    const what = asked ? `: ${asked}` : ".";
    return e.decision.allow ? `Allowed${what}` : e.decision.by === "timeout" ? `Not allowed (no answer in time)${what}` : e.decision.by === "stop" ? `Not allowed (session ended)${what}` : `Not allowed${what}`;
  }
  if (/^snapshot of /.test(e.text)) return undefined;
  if (e.text === "interrupted") return "Paused.";
  const end = e.text.match(/^(ended|stopped): (.*)$/s);
  if (!end) return e.text;
  const why = whyEnded(end[2]);
  return `Session ${end[1]}.${why && ` ${why}`}`;
}

/** A git diff as files: name, lines added and removed, and its lines (without git's headers). */
export function filesOf(diff) {
  const out = [];
  let f;
  let inHunk = false;
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) {
      f = { file: l.replace(/^diff --git .* b\//, "").replace(/"$/, ""), add: 0, del: 0, lines: [] };
      out.push(f);
      inHunk = false;
    } else if (!f) continue;
    else if (l.startsWith("@@")) {
      inHunk = true;
      f.lines.push(l);
    } else if (!inHunk) {
      if (l.startsWith("GIT binary patch") || l.startsWith("Binary files")) f.binary = true;
      else if (l.startsWith("deleted file")) f.gone = true;
      else if (l.startsWith("+++ b/")) f.file = l.slice(6).replace(/\t$/, "");
    } else if (/^[ +\\-]/.test(l)) {
      if (l[0] === "+") f.add++;
      if (l[0] === "-") f.del++;
      f.lines.push(l);
    }
  }
  return out;
}

/** An agent's answer (Markdown) as blocks: {type: "p" | "h" | "pre" | "ul" | "ol", text or items}. */
export function blocks(text) {
  const out = [];
  let code;
  for (const l of text.replace(/\r/g, "").split("\n")) {
    if (/^\s*```/.test(l)) {
      if (code) code = undefined;
      else out.push((code = { type: "pre", text: "" }));
      continue;
    }
    if (code) {
      code.text += (code.text ? "\n" : "") + l;
      continue;
    }
    const last = out.at(-1);
    const li = l.match(/^\s*(?:([-*+])|\d+[.)])\s+(.*)$/);
    const head = l.match(/^#{1,6}\s+(.*)$/);
    if (!l.trim()) out.push({ type: "gap" });
    else if (head) out.push({ type: "h", text: head[1] });
    else if (li) {
      const type = li[1] ? "ul" : "ol";
      const list = last?.type === type ? last : last?.type === "gap" && out.at(-2)?.type === type ? out.at(-2) : undefined;
      if (list) list.items.push(li[2]);
      else out.push({ type, items: [li[2]] });
    } else if (last?.type === "p") last.text += `\n${l}`;
    else if ((last?.type === "ul" || last?.type === "ol") && /^\s/.test(l)) last.items[last.items.length - 1] += ` ${l.trim()}`;
    else out.push({ type: "p", text: l });
  }
  return out.filter((b) => b.type !== "gap");
}
/** A line's parts: plain text, `code` and **bold**. */
export const parts = (text) => text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).filter(Boolean).map((x) => (/^`.+`$/.test(x) ? { code: x.slice(1, -1) } : /^\*\*.+\*\*$/.test(x) ? { bold: x.slice(2, -2) } : { text: x }));

const SIGN_IN = { claude: "claude auth login", codex: "codex login", copilot: "copilot login" };
/** Why an agent can't start on a machine: a sentence, and the command that helps. */
export function cantStart(agent, machine, why) {
  const who = NAMES[agent] ?? agent;
  if (why === "not signed in") return { text: `${who} isn't signed in on ${machine}. To sign in, run this there:`, command: SIGN_IN[agent] };
  if (/^not installed/.test(why)) return { text: `${who} isn't installed on ${machine}.` };
  if (/still checking/.test(why)) return { text: `Checking which agents are installed on ${machine}.` };
  if (/without keys/.test(why)) return { text: `Agents are blocked on ${machine} because your pool doesn't require sign-in.` };
  if (/plain HTTP/.test(why)) return { text: `Agents are blocked on ${machine} until it connects to the pool over HTTPS.` };
  if (/^its version check/.test(why)) return { text: `${who} doesn't start on ${machine}. Run it in a terminal there to see why.` };
  return { text: `${who} can't start on ${machine}: ${why}` };
}
