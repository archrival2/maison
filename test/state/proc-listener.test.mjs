// The process listening on a port, from /proc alone (a Linux machine without ss, such as the container worker).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { procListenerPid } from "../../packages/worker/dist/llm.js";
import { tmpDir, rmQuiet } from "../helpers.mjs";

test("a listening port's process is found from /proc/net and the processes' sockets", { skip: process.platform === "win32" && "symlinks need privileges on Windows" }, () => {
  const proc = tmpDir("bm-proc-");
  try {
    const head = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
    // 11434 = 0x2CAA listening (inode 555); the same port in another state, and another port, don't count.
    fs.mkdirSync(path.join(proc, "net"));
    fs.writeFileSync(path.join(proc, "net/tcp"), head + "   0: 0100007F:2CAA 00000000:0000 01 00000000:00000000 00:00000000 00000000  1000        0 777 1\n   1: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 888 1\n");
    fs.writeFileSync(path.join(proc, "net/tcp6"), head + "   0: 00000000000000000000000000000000:2CAA 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 555 1\n");
    for (const [pid, links] of [["10", ["socket:[888]", "/dev/null"]], ["42", ["pipe:[1]", "socket:[555]"]]]) {
      fs.mkdirSync(path.join(proc, pid, "fd"), { recursive: true });
      links.forEach((l, i) => fs.symlinkSync(l, path.join(proc, pid, "fd", String(i))));
    }
    fs.mkdirSync(path.join(proc, "self"));
    assert.equal(procListenerPid(11434, proc), 42);
    assert.equal(procListenerPid(8080, proc), 10);
    assert.equal(procListenerPid(9999, proc), undefined);
  } finally {
    rmQuiet(proc);
  }
});
