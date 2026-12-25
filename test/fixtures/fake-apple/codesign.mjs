import fs from "node:fs";
import path from "node:path";
import { argv, opt, host, log, die, sha } from "./common.mjs";
log("codesign");
const target = argv[argv.length - 1];
const exeOf = (app) => {
  const dir = path.join(app, "Contents", "MacOS");
  return path.join(dir, fs.readdirSync(dir)[0]);
};
const sigFile = (t) => (t.endsWith(".app") ? path.join(t, "Contents", "_CodeSignature", "CodeResources") : `${t}.sig`);
const contentOf = (t) => (t.endsWith(".app") ? fs.readFileSync(exeOf(t)) : fs.readFileSync(t));
if (argv[0] === "--help") process.exit(0);
if (argv.includes("--sign")) {
  const id = opt("--sign");
  if (id !== "-" && !host.identities.includes(id)) die(`${id}: no identity found`);
  fs.mkdirSync(path.dirname(sigFile(target)), { recursive: true });
  fs.writeFileSync(sigFile(target), JSON.stringify({ id, hash: sha(contentOf(target)), runtime: argv.includes("runtime") }));
  console.log(`${target}: signed app bundle with Mach-O universal`);
} else if (argv.includes("--verify")) {
  if (!fs.existsSync(sigFile(target))) die(`${target}: code object is not signed at all`);
  const s = JSON.parse(fs.readFileSync(sigFile(target), "utf8"));
  if (s.hash !== sha(contentOf(target))) die(`${target}: invalid signature (code or signature have been modified)`);
  console.log(`${target}: valid on disk\n${target}: satisfies its Designated Requirement`);
} else if (argv[0] === "-dv") {
  const s = JSON.parse(fs.readFileSync(sigFile(target), "utf8"));
  console.error(`Executable=${target}\n${s.id === "-" ? "Signature=adhoc" : `Authority=${s.id}\nAuthority=Developer ID Certification Authority`}`);
} else die(`fake codesign: ${argv.join(" ")}?`, 2);
