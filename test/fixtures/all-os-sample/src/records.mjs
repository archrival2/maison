import fs from "node:fs";
import os from "node:os";

// Seeded bug: the file's line endings are as committed (LF), not the OS's; on Windows os.EOL is "\r\n".
export function records(file) {
  return fs.readFileSync(file, "utf8").split(os.EOL).filter(Boolean);
}
