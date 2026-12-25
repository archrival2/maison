import { argv, host, log } from "./common.mjs";
log("security");
if (argv[0] === "find-identity") {
  host.identities.forEach((id, i) => console.log(`  ${i + 1}) ${"AB12".repeat(10)} "${id}"`));
  console.log(`     ${host.identities.length} valid identities found`);
}
