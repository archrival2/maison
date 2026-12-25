// A small generated release tree for the packaging tests: the layout of scripts/release/build.mjs's, with a manifest
// whose hashes match.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function fakeTree(dir, { testBuild = true } = {}) {
  const t = path.join(dir, "maison-0.1.0");
  const files = {
    "bin/maison": "#!/bin/sh\nexec \"${MAISON_NODE:-node}\" \"$(dirname \"$(readlink -f \"$0\")\")/../lib/maison.mjs\" \"$@\"\n",
    "bin/maison.cmd": "@echo off\r\n",
    "lib/maison.mjs": "console.log('maison', process.argv.slice(2).join(' '));\n",
    "lib/worker.mjs": "\n",
    "share/static/index.html": "<!doctype html>\n",
    "share/gnome-shell/maison-indicator@maison/metadata.json": "{}\n",
    "share/changes.json": JSON.stringify([{ version: "0.1.0", at: "2026-12-18T12:00:00.000Z", text: "`maison x` is new." }, { version: "0.1.0", at: "2026-12-01T12:00:00.000Z", text: "An old one." }]),
    "LICENSE": "MIT License\n",
    "THIRD-PARTY.md": "# Third-party notices\n",
  };
  const sums = {};
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(t, f)), { recursive: true });
    fs.writeFileSync(path.join(t, f), body);
    sums[f] = crypto.createHash("sha256").update(body).digest("hex");
  }
  const manifest = { name: "maison", version: "0.1.0", commit: "bcdb4482704e", builtAt: "2026-12-18T14:30:05.000Z", nodeMin: "22.19.0", targets: ["any"], testBuild, files: sums };
  fs.writeFileSync(path.join(t, "manifest.json"), JSON.stringify(manifest, null, 2));
  return t;
}
