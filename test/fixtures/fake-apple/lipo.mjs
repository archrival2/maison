import fs from "node:fs";
import { argv, opt, log, die } from "./common.mjs";
log("lipo");
const archOf = (f) => /^FAKE-MACHO arch=(\S+)/.exec(fs.readFileSync(f, "utf8"))?.[1].split(",") ?? die(`fatal error: lipo: can't figure out the architecture type of: ${f}`);
if (argv[0] === "-info") process.exit(0);
else if (argv[0] === "-archs") console.log(archOf(argv[1]).join(" "));
else if (argv[0] === "-create") {
  const ins = argv.slice(1, argv.indexOf("-output"));
  const body = [...new Set(ins.flatMap((f) => fs.readFileSync(f, "utf8").split("\n").slice(1)).filter(Boolean))].join("\n") + "\n";
  fs.writeFileSync(opt("-output"), `FAKE-MACHO arch=${ins.flatMap(archOf).join(",")}\n${body}`);
} else die(`fake lipo: ${argv.join(" ")}?`, 2);
