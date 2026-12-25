// A zip of the files jobs made, written as it is sent: what a browser downloads opens on every OS with a double click
// (the archives kept on disk are .tar.zst, which many can't open). Files over 4 GB and more than 65,535 files use the
// format's 64-bit fields.
import zlib from "node:zlib";
import { once } from "node:events";
import type { Writable } from "node:stream";
import type { Encoding } from "@maison/shared";
import { readArchive } from "./artifacts.js";

export type ZipSource = { file: string; encoding: Encoding; /** Put in front of a name that is already taken. */ prefix: string };

const MAX32 = 0xffffffff;
const HUGE = 0xf0000000; // sizes near the limit get 64-bit fields: the compressed size isn't known when a file starts

const dosTime = (sec: number) => {
  const d = new Date(Math.max(sec * 1000, Date.UTC(1980, 0, 2)));
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
};
const u64 = (...ns: number[]) => {
  const b = Buffer.alloc(ns.length * 8);
  ns.forEach((n, i) => b.writeBigUInt64LE(BigInt(n), i * 8));
  return b;
};

/** Writes to a download at its reader's pace; throws once the reader has left. */
export const sendTo = (out: Writable) => async (b: Buffer) => {
  if (!out.destroyed && !out.write(b))
    await new Promise<void>((resolve) => {
      const go = () => (out.off("drain", go).off("close", go), resolve());
      out.on("drain", go).on("close", go);
    });
  if (out.destroyed) throw Object.assign(new Error("the download was stopped"), { code: "ECANCELED" });
};

/** Write every file of `sources` to `out` as one zip. Names are the archives' own; a second file of a name gets its source's prefix. */
export async function writeZip(sources: ZipSource[], out: Writable): Promise<number> {
  let at = 0;
  const send = sendTo(out);
  const put = (b: Buffer) => ((at += b.length), send(b));
  const central: Buffer[] = [];
  const names = new Set<string>();
  for (const s of sources) {
    let finish: (() => Promise<void>) | undefined;
    await readArchive(s.file, s.encoding, async (e) => {
      await finish?.();
      finish = undefined;
      if (e.type !== "file") return undefined;
      let name = e.path;
      if (names.has(name)) name = `${s.prefix}/${name}`;
      if (names.has(name)) return undefined;
      names.add(name);
      const start = at;
      const big = e.size >= HUGE;
      const nameBytes = Buffer.from(name, "utf8");
      const { time, date } = dosTime(e.mtime);
      const head = Buffer.alloc(30);
      head.writeUInt32LE(0x04034b50, 0);
      head.writeUInt16LE(big ? 45 : 20, 4);
      head.writeUInt16LE(0x0808, 6); // sizes follow the data; names are UTF-8
      head.writeUInt16LE(8, 8);
      head.writeUInt16LE(time, 10);
      head.writeUInt16LE(date, 12);
      if (big) (head.writeUInt32LE(MAX32, 18), head.writeUInt32LE(MAX32, 22));
      head.writeUInt16LE(nameBytes.length, 26);
      head.writeUInt16LE(big ? 20 : 0, 28);
      await put(Buffer.concat([head, nameBytes, ...(big ? [Buffer.from([1, 0, 16, 0]), u64(0, 0)] : [])]));
      // Pictures and video don't get smaller: the fastest setting costs little and still helps with text.
      const deflate = zlib.createDeflateRaw({ level: 1 });
      let crc = 0;
      let packed = 0;
      const sent = (async () => {
        for await (const b of deflate) ((packed += b.length), await put(b));
      })();
      sent.catch(() => deflate.destroy());
      finish = async () => {
        deflate.end();
        await sent;
        const tail = Buffer.alloc(8);
        tail.writeUInt32LE(0x08074b50, 0);
        tail.writeUInt32LE(crc, 4);
        const sizes = Buffer.alloc(8);
        if (!big) (sizes.writeUInt32LE(packed, 0), sizes.writeUInt32LE(e.size, 4));
        await put(Buffer.concat([tail, big ? u64(packed, e.size) : sizes]));
        const wide = big || start >= MAX32;
        const extra = wide ? Buffer.concat([Buffer.from([1, 0, 24, 0]), u64(e.size, packed, start)]) : Buffer.alloc(0);
        const c = Buffer.alloc(46);
        c.writeUInt32LE(0x02014b50, 0);
        c.writeUInt16LE(0x032d, 4); // made on a Unix system, so the permissions count
        c.writeUInt16LE(wide ? 45 : 20, 6);
        c.writeUInt16LE(0x0808, 8);
        c.writeUInt16LE(8, 10);
        c.writeUInt16LE(time, 12);
        c.writeUInt16LE(date, 14);
        c.writeUInt32LE(crc, 16);
        c.writeUInt32LE(wide ? MAX32 : packed, 20);
        c.writeUInt32LE(wide ? MAX32 : e.size, 24);
        c.writeUInt16LE(nameBytes.length, 28);
        c.writeUInt16LE(extra.length, 30);
        c.writeUInt32LE((0o100000 | (e.mode & 0o777 || 0o644)) * 0x10000, 38);
        c.writeUInt32LE(wide ? MAX32 : start, 42);
        central.push(Buffer.concat([c, nameBytes, extra]));
      };
      return async (chunk: Buffer) => {
        crc = zlib.crc32(chunk, crc);
        if (deflate.destroyed) return void (await sent);
        if (!deflate.write(chunk)) await Promise.race([once(deflate, "drain"), sent]);
      };
    });
    await finish?.();
  }
  const dir = at;
  for (const c of central) await put(c);
  const size = at - dir;
  const n = central.length;
  if (n >= 0xffff || dir >= MAX32 || size >= MAX32) {
    const end64 = at;
    const e = Buffer.alloc(56);
    e.writeUInt32LE(0x06064b50, 0);
    u64(44).copy(e, 4);
    e.writeUInt16LE(45, 12);
    e.writeUInt16LE(45, 14);
    u64(n, n, size, dir).copy(e, 24);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    u64(end64).copy(loc, 8);
    loc.writeUInt32LE(1, 16);
    await put(Buffer.concat([e, loc]));
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Math.min(n, 0xffff), 8);
  end.writeUInt16LE(Math.min(n, 0xffff), 10);
  end.writeUInt32LE(Math.min(size, MAX32), 12);
  end.writeUInt32LE(Math.min(dir, MAX32), 16);
  await put(end);
  return n;
}
