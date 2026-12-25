import fs from "node:fs";
import { host, log } from "./common.mjs";
log("run");
const text = fs.readFileSync(process.argv[2], "utf8").split("\n");
const archs = /^FAKE-MACHO arch=(\S+)/.exec(text[0])?.[1].split(",") ?? [];
if (!archs.includes(host.native)) {
  console.error(`Bad CPU type in executable (${archs.join(",")} on ${host.native})`);
  process.exit(86);
}
console.log(text.slice(1).filter(Boolean).flatMap((l) => { const m = /^\[(\w+)\] (.*)$/.exec(l); return !m ? [l] : m[1] === host.native ? [m[2]] : []; }).join("\n"));
