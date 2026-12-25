#!/usr/bin/env node
// Print a Maison config file (JSON with comments, see packages/shared/src/format.ts) as plain JSON, or one top-level
// field of it: node scripts/jsonc.mjs FILE [FIELD]. Standalone (no build needed), for container-update.sh.
import fs from "node:fs";

function strip(text) {
  let out = "";
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = text.length;
  const skipWsComments = (j) => {
    for (;;) {
      while (j < n && /\s/.test(text[j])) j++;
      if (text[j] === "/" && text[j + 1] === "/") while (j < n && text[j] !== "\n") j++;
      else if (text[j] === "/" && text[j + 1] === "*") j = text.indexOf("*/", j + 2) < 0 ? n : text.indexOf("*/", j + 2) + 2;
      else return j;
    }
  };
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      const j = skipWsComments(i);
      out += " ";
      i = j;
    } else if (c === ",") {
      const j = skipWsComments(i + 1);
      out += text[j] === "}" || text[j] === "]" ? "" : ",";
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const [file, field] = process.argv.slice(2);
if (!file) {
  console.error("usage: node scripts/jsonc.mjs FILE [FIELD]");
  process.exit(2);
}
const data = JSON.parse(strip(fs.readFileSync(file, "utf8")));
if (field === undefined) process.stdout.write(JSON.stringify(data));
else {
  const v = data[field];
  process.stdout.write(v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v));
}
