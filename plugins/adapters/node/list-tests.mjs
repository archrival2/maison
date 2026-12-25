// The node adapter's test list (maison run --shards): every file the test script's globs match, one per line.
import fs from "node:fs";
import path from "node:path";

const seen = new Set();
for (const g of process.argv.slice(2)) {
  const found = fs.globSync?.(g) ?? [];
  for (const f of found.length ? found : fs.existsSync(g) ? [g] : []) seen.add(f.split(path.sep).join("/"));
  if (!fs.globSync && !fs.existsSync(g)) console.log(`maison-lost ${g}: this Node.js can't list the files of a pattern`);
}
for (const f of [...seen].sort()) {
  if (/(^|\/)node_modules\//.test(f)) continue; // node --test leaves these out of a pattern's files
  // node --test reads each argument as a pattern again ("app/[id]/page.test.js").
  const id = f.replace(/[[(*?]/g, "[$&]");
  console.log(id === f || fs.globSync?.(id).some((x) => x.split(path.sep).join("/") === f) ? `maison-file ${id}` : `maison-lost ${f}: its name is a pattern for Node.js`);
}
