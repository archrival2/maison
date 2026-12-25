// A small compressed upload can declare a great deal. An extended (PAX) header is never held past 64 KiB, and an
// archive that unpacks past the cap is refused as soon as its headers say so, before its data is read.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { tmpDir, rmQuiet } from "../helpers.mjs";
import { readTar, MAX_PAX_BYTES } from "../../packages/shared/dist/index.js";
import { listArchive } from "../../packages/coordinator/dist/artifacts.js";

function header(name, size, type) {
  const h = Buffer.alloc(512);
  h.write(name, 0, "utf8");
  h.write("0000644\0", 100);
  h.write(size.toString(8).padStart(11, "0") + "\0", 124);
  h.write("00000000000\0", 136);
  h.write(type, 156);
  h.write("ustar\0", 257);
  return h;
}

/** A header, then `size` zero bytes made as they are read (never all in memory). */
async function* bomb(name, size, type) {
  yield header(name, size, type);
  const chunk = Buffer.alloc(1 << 20);
  for (let n = 0; n < size; n += chunk.length) yield chunk.subarray(0, Math.min(chunk.length, size - n));
}

test("an extended header over 64 KiB is refused at its header, not read into memory", async () => {
  const before = process.memoryUsage().rss;
  let read = 0;
  const src = (async function* () {
    for await (const c of bomb("PaxHeader", 400 * 1048576, "x")) {
      read += c.length;
      yield c;
    }
  })();
  await assert.rejects(readTar(src, () => undefined), new RegExp(`^Error: tar: an extended header of ${400 * 1048576} bytes \\(at most ${MAX_PAX_BYTES}\\)$`));
  assert.ok(read < 4 * 1048576, `stopped early (read ${read} bytes)`);
  assert.ok(process.memoryUsage().rss - before < 200 * 1048576, "no 400 MB buffer");
});

test("an archive that unpacks past the cap is refused at the header that says so; the coordinator's listing uses the cap", async () => {
  let read = 0;
  const src = (async function* () {
    for await (const c of bomb("big.bin", 2 * 1024 * 1048576, "0")) {
      read += c.length;
      yield c;
    }
  })();
  await assert.rejects(readTar(src, () => undefined, { maxBytes: 100 * 1048576 }), /^Error: the archive unpacks to more than 100 MB$/);
  assert.ok(read < 4 * 1048576, `refused before reading the data (read ${read} bytes)`);
  // The same bomb, compressed (a few MB), through the coordinator's listing of an upload.
  const dir = tmpDir("bm-bomb-");
  try {
    const file = path.join(dir, "a.tar.gz");
    await pipeline(Readable.from(bomb("big.bin", 512 * 1048576, "0")), zlib.createGzip({ level: 1 }), fs.createWriteStream(file));
    assert.ok(fs.statSync(file).size < 4 * 1048576);
    await assert.rejects(listArchive(file, "gzip", 64 * 1048576), /unpacks to more than 64 MB/);
  } finally {
    rmQuiet(dir);
  }
});
