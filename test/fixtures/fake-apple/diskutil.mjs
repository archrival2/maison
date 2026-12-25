// diskutil image (macOS 27): create from, attach, info; diskutil eject. {"noDiskutilImage": true} in host.json: an
// older macOS without it (hdiutil is used instead).
import fs from "node:fs";
import { argv, opt, host, log, die, pack, unpack } from "./common.mjs";
log("diskutil");
const MAGIC = "FAKEDMG1\n";
const last = argv[argv.length - 1];
if (argv[0] === "image" && host.noDiskutilImage) die('Could not find verb "image"', 1);
if (argv[0] === "image" && argv[1] === "--help") console.log("OVERVIEW: Manipulate disk images\nSUBCOMMANDS:\n  attach\n  info\n  create");
else if (argv[0] === "image" && argv[1] === "create" && argv[2] === "from") {
  fs.writeFileSync(last, MAGIC + JSON.stringify({ volname: opt("--volumeName"), files: pack(argv[argv.length - 2]) }));
  console.log(`Created ${last}`);
} else if (argv[0] === "image" && argv[1] === "attach") {
  if (!argv.includes("--readOnly")) die("refusing: the test wants a read-only mount");
  const j = JSON.parse(fs.readFileSync(last, "utf8").slice(MAGIC.length));
  unpack(j.files, opt("--mountPoint"));
  console.log(`/dev/disk9\t\t\n/dev/disk9s1\tApple_HFS\t${opt("--mountPoint")}`);
} else if (argv[0] === "image" && argv[1] === "info") {
  if (!fs.readFileSync(last, "utf8").startsWith(MAGIC)) die("not a disk image");
  console.log("Format: UDZO");
} else if (argv[0] === "eject") {
  fs.rmSync(argv[1], { recursive: true, force: true });
  console.log(`Disk ${argv[1]} ejected`);
} else die(`fake diskutil: ${argv.join(" ")}?`, 2);
