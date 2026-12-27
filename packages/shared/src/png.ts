// PNG in and out, and pictures made smaller, in plain Node (zlib): no image library. For the comparison of screenshots
// (imgdiff), the helper's pictures of apps, and the sheet of a render's frames.
import zlib from "node:zlib";

/** An image as 8-bit RGBA. */
export type Image = { width: number; height: number; rgba: Buffer };

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Decode a PNG (any colour type, bit depths 1-16, not interlaced) to 8-bit RGBA. One of more than `most` pixels is refused. */
export function decodePng(buf: Buffer, most = 200_000_000): Image {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIG)) throw new Error("not a PNG file");
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let type = 0;
  let interlace = 0;
  let palette: Buffer | undefined;
  let trns: Buffer | undefined;
  const idat: Buffer[] = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const kind = buf.toString("latin1", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (data.length !== len) throw new Error(`the PNG is cut short (in its ${kind} chunk)`);
    pos += 12 + len;
    if (kind === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      type = data[9];
      interlace = data[12];
    } else if (kind === "PLTE") palette = data;
    else if (kind === "tRNS") trns = data;
    else if (kind === "IDAT") idat.push(data);
    else if (kind === "IEND") break;
  }
  if (!width || !height) throw new Error("the PNG has no size (no IHDR)");
  if (width * height > most) throw new Error(`the PNG is too big (${width}x${height})`);
  if (interlace) throw new Error("interlaced PNGs are not supported");
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[type];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth)) throw new Error(`unsupported PNG (colour type ${type}, ${depth} bits)`);
  if (type === 3 && !palette) throw new Error("the PNG has a palette colour type but no palette");
  const bpp = Math.max(1, (channels * depth) >> 3);
  const stride = Math.ceil((width * channels * depth) / 8);
  // (Some programs write a little more than the picture. A file that unpacks to far more is refused.)
  const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: height * (stride + 1) + 65536 });
  if (raw.length < height * (stride + 1)) throw new Error("the PNG's image data is cut short");
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = px.subarray(y * stride, (y + 1) * stride);
    const up = y ? px.subarray((y - 1) * stride, y * stride) : undefined;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = up ? up[i] : 0;
      const c = up && i >= bpp ? up[i - bpp] : 0;
      let v = src[i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (f !== 0) throw new Error(`the PNG has an unknown row filter (${f})`);
      row[i] = v & 0xff;
    }
  }
  // One sample (0-255) of pixel x's channel ch in row y.
  const max = (1 << depth) - 1;
  const sample = (y: number, x: number, ch: number): number => {
    if (depth === 8) return px[y * stride + x * channels + ch];
    if (depth === 16) return px[y * stride + (x * channels + ch) * 2];
    const bit = (x * channels + ch) * depth;
    const v = (px[y * stride + (bit >> 3)] >> (8 - depth - (bit & 7))) & max;
    return type === 3 ? v : Math.round((v * 255) / max);
  };
  const raw16 = (y: number, x: number, ch: number): number => (depth === 16 ? px.readUInt16BE(y * stride + (x * channels + ch) * 2) : -1);
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      let r: number, g: number, b: number;
      let a = 255;
      if (type === 3) {
        const i = sample(y, x, 0);
        r = palette![i * 3] ?? 0;
        g = palette![i * 3 + 1] ?? 0;
        b = palette![i * 3 + 2] ?? 0;
        a = trns && i < trns.length ? trns[i] : 255;
      } else if (type === 0 || type === 4) {
        r = g = b = sample(y, x, 0);
        if (type === 4) a = sample(y, x, 1);
        else if (trns && trns.length >= 2 && (depth === 16 ? raw16(y, x, 0) : Math.round((sample(y, x, 0) * max) / 255)) === trns.readUInt16BE(0)) a = 0;
      } else {
        r = sample(y, x, 0);
        g = sample(y, x, 1);
        b = sample(y, x, 2);
        if (type === 6) a = sample(y, x, 3);
        else if (trns && trns.length >= 6) {
          const t = [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)];
          const v = depth === 16 ? [raw16(y, x, 0), raw16(y, x, 1), raw16(y, x, 2)] : [r, g, b];
          if (v[0] === t[0] && v[1] === t[1] && v[2] === t[2]) a = 0;
        }
      }
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = a;
    }
  return { width, height, rgba };
}

function chunk(kind: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(kind, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** Filter 1 (each byte less the one a pixel before): screenshots are mostly flat, so it packs well. */
function rgbaRows({ width, height, rgba }: Image): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const o = y * (stride + 1);
    raw[o] = 1;
    for (let i = 0; i < stride; i++) raw[o + 1 + i] = (rgba[y * stride + i]! - (i >= 4 ? rgba[y * stride + i - 4]! : 0)) & 0xff;
  }
  return raw;
}

/** RGB rows, each with the filter that leaves the smallest numbers (what PNG's authors advise, and libpng does). */
function opaqueRows({ width, height, rgba }: Image): Buffer {
  const n = width * 3;
  const raw = Buffer.alloc(height * (n + 1));
  let up = Buffer.alloc(n);
  let row = Buffer.alloc(n);
  const tries = [0, 1, 2, 3, 4].map(() => Buffer.alloc(n));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rgba.copy(row, x * 3, (y * width + x) * 4, (y * width + x) * 4 + 3);
    const sums = [0, 0, 0, 0, 0];
    for (let i = 0; i < n; i++) {
      const v = row[i]!, a = i < 3 ? 0 : row[i - 3]!, b = up[i]!, c = i < 3 ? 0 : up[i - 3]!;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      const less = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c];
      for (let f = 0; f < 5; f++) {
        const d = (v - less[f]!) & 0xff;
        tries[f]![i] = d;
        sums[f]! += d < 128 ? d : 256 - d;
      }
    }
    const best = sums.indexOf(Math.min(...sums));
    raw[y * (n + 1)] = best;
    tries[best]!.copy(raw, y * (n + 1) + 1);
    [up, row] = [row, up];
  }
  return raw;
}

/** Encode 8-bit RGBA as a PNG. opaque: without its alpha channel, and packed as small as a render packs. */
export function encodePng(img: Image, o: { opaque?: boolean } = {}): Buffer {
  const { width, height } = img;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = o.opaque ? 2 : 6;
  const raw = o.opaque ? opaqueRows(img) : rgbaRows(img);
  return Buffer.concat([SIG, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** Each pixel is the average of the ones it stands for. */
export function shrink(img: Image, width: number, height: number): Image {
  if (width === img.width && height === img.height) return img;
  const rgba = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor((y * img.height) / height);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * img.height) / height));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor((x * img.width) / width);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * img.width) / width));
      let r = 0, g = 0, b = 0;
      for (let v = y0; v < y1; v++)
        for (let i = (v * img.width + x0) * 4, end = (v * img.width + x1) * 4; i < end; i += 4) (r += img.rgba[i]!), (g += img.rgba[i + 1]!), (b += img.rgba[i + 2]!);
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * width + x) * 4;
      (rgba[o] = Math.round(r / n)), (rgba[o + 1] = Math.round(g / n)), (rgba[o + 2] = Math.round(b / n));
    }
  }
  return { width, height, rgba };
}
