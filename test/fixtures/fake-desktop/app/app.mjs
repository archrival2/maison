// The fake desktop program: "shows" its window by writing what it draws for capture.mjs, then waits to be stopped.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const look = JSON.parse(fs.readFileSync(path.join(here, "look.json"), "utf8"));
// Windows: started through cmd.exe, whose process id the helper knows.
const pid = process.platform === "win32" ? process.ppid : process.pid;
const dir = process.env.FAKE_DESKTOP_DIR;
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, `window-${pid}.json`), JSON.stringify({ ...look, args: process.argv.slice(2) }));
setTimeout(() => {}, 600_000);
