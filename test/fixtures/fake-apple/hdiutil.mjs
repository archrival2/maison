import fs from "node:fs";
import path from "node:path";
import { argv, opt, log, die, pack, unpack } from "./common.mjs";
log("hdiutil");
const MAGIC = "FAKEDMG1\n";
if (argv[0] === "info") process.exit(0);
else if (argv[0] === "create") {
  const out = argv[argv.length - 1];
  fs.writeFileSync(out, MAGIC + JSON.stringify({ volname: opt("-volname"), files: pack(opt("-srcfolder")) }));
  console.log(`created: ${out}`);
} else if (argv[0] === "verify") {
  if (!fs.readFileSync(argv[1], "utf8").startsWith(MAGIC)) die("hdiutil: verify failed - image not recognized");
  console.log(`hdiutil: verify: checksum of "${argv[1]}" is VALID`);
} else if (argv[0] === "attach") {
  const j = JSON.parse(fs.readFileSync(argv[1], "utf8").slice(MAGIC.length));
  unpack(j.files, opt("-mountpoint"));
  // Signatures are files here; they come out with the rest.
  console.log(`/dev/disk9s1\tApple_HFS\t${opt("-mountpoint")}`);
} else if (argv[0] === "detach") {
  fs.rmSync(argv[1], { recursive: true, force: true });
  console.log(`"disk9" ejected.`);
} else die(`fake hdiutil: ${argv.join(" ")}?`, 2);
