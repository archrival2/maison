#!/usr/bin/env node
// Everything the product shows of the logo, made from the originals in brand/:
//   packages/coordinator/static/maison.svg, mark.svg, icon-small.svg   for the dashboard, setup and signing in
//   packaging/macos/resources/background.png, background-dark.png   the O beside the Mac installer's steps
//   packaging/macos/resources/maison.icns, packaging/windows/maison.ico   the icon
//   packaging/windows/ui/Art.cs   the logo and the O in the Windows installer's window
//   indicators/gnome/maison-indicator@maison/icons/   the O in one colour, one file per state, for the top bar and a Mac's menu bar
// The results are kept in git: run this only after the logo changed, with rsvg-convert installed.
//
//   node packaging/art/make.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const brand = (f) => fs.readFileSync(path.join(root, "brand", f), "utf8");
const out = (f) => path.join(root, "packaging", f);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "maison-art-"));
const shape = (f) => / d="([^"]+)"/.exec(brand(f))[1];

for (const f of ["maison.svg", "mark.svg", "icon-small.svg"]) fs.writeFileSync(path.join(root, "packages/coordinator/static", f), brand(f));

const png = (svg, w, file) => {
  const f = path.join(tmp, "x.svg");
  fs.writeFileSync(f, svg);
  execFileSync("rsvg-convert", ["-w", String(w), "-o", file, f]);
  return fs.readFileSync(file);
};
/** Say that a PNG is drawn at twice the size it is shown at (144 dots an inch), as macOS reads it. */
const at2x = (b) => {
  const body = Buffer.concat([Buffer.from("pHYs"), Buffer.from([0, 0, 0x16, 0x25, 0, 0, 0x16, 0x25, 1])]);
  let c = ~0;
  for (const x of body) for (let i = ((c ^= x), 0); i < 8; i++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  const n = Buffer.alloc(4), crc = Buffer.alloc(4);
  n.writeUInt32BE(9);
  crc.writeUInt32BE(~c >>> 0);
  return Buffer.concat([b.subarray(0, 33), n, body, crc, b.subarray(33)]);
};

// ---- the Mac installer's background: the O at the bottom left, under the list of steps
for (const [name, colour] of [["background", "#141414"], ["background-dark", "#f4c21f"]]) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 176 236"><path transform="translate(24 78) scale(1.3)" fill="${colour}" d="${shape("mark.svg")}"/></svg>`;
  fs.writeFileSync(out(`macos/resources/${name}.png`), at2x(png(svg, 352, path.join(tmp, "b.png"))));
}

// ---- the icon, with the wider snip below 48 pixels. A Mac's larger icons have a margin, in hundredths.
const drawn = (size, margin = 0) => {
  if (size < 48) return png(brand("icon-small.svg"), size, path.join(tmp, "i.png"));
  const inner = brand("icon.svg").replace("<svg ", `<svg x="${margin}" y="${margin}" width="${100 - 2 * margin}" height="${100 - 2 * margin}" `);
  return png(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${inner}</svg>`, size, path.join(tmp, "i.png"));
};
const icns = [["icp4", 16], ["icp5", 32], ["ic07", 128], ["ic08", 256], ["ic09", 512], ["ic10", 1024], ["ic11", 32], ["ic12", 64], ["ic13", 256], ["ic14", 512]].map(([type, size]) => {
  const b = drawn(size, 8);
  const h = Buffer.alloc(8);
  h.write(type, "latin1");
  h.writeUInt32BE(b.length + 8, 4);
  return Buffer.concat([h, b]);
});
const icnsHead = Buffer.alloc(8);
icnsHead.write("icns", "latin1");
icnsHead.writeUInt32BE(8 + icns.reduce((n, b) => n + b.length, 0), 4);
fs.writeFileSync(out("macos/resources/maison.icns"), Buffer.concat([icnsHead, ...icns]));

const sizes = [16, 20, 24, 32, 40, 48, 64, 256];
const images = sizes.map((s) => drawn(s));
const dir = Buffer.alloc(6 + 16 * sizes.length);
dir.writeUInt16LE(1, 2);
dir.writeUInt16LE(sizes.length, 4);
let at = dir.length;
sizes.forEach((s, i) => {
  const e = 6 + 16 * i;
  dir[e] = dir[e + 1] = s % 256;
  dir.writeUInt16LE(1, e + 4);
  dir.writeUInt16LE(32, e + 6);
  dir.writeUInt32LE(images[i].length, e + 8);
  dir.writeUInt32LE(at, e + 12);
  at += images[i].length;
});
fs.writeFileSync(out("windows/maison.ico"), Buffer.concat([dir, ...images]));

// ---- the icon in the top bar and the menu bar, which give it their own colour. A mark takes the lower right corner.
const left = "M7 2L4.5 2L1 5.5L1 11.5L4.5 15L7 15L7 12L4 9.5L4 7L7 5Z";
const right = "M9 1L11.5 1L15 4.5L15 10.5L11.5 14L9 14L9 11L12 9L12 6.5L9 4Z";
const cut = "M9 1L11.5 1L15 4.5L15 8.17A5 5 0 0 0 12 7.52L12 6.5L9 4Z";
const states = {
  idle: left + right,
  unreachable: left + right,
  running: `${left}${cut}M9 12.5A3.5 3.5 0 0 1 16 12.5A3.5 3.5 0 0 1 9 12.5Z`,
  failed: `${left}${cut}M10.6 9.2L12.5 11.1L14.4 9.2L15.8 10.6L13.9 12.5L15.8 14.4L14.4 15.8L12.5 13.9L10.6 15.8L9.2 14.4L11.1 12.5L9.2 10.6Z`,
};
const icons = path.join(root, "indicators/gnome/maison-indicator@maison/icons");
fs.mkdirSync(icons, { recursive: true });
for (const [state, d] of Object.entries(states))
  fs.writeFileSync(path.join(icons, `maison-${state}-symbolic.svg`), `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="#141414"${state === "unreachable" ? ' fill-opacity=".4"' : ""} d="${d}"/></svg>\n`);

// ---- the Windows installer's window draws these two itself
fs.writeFileSync(
  out("windows/ui/Art.cs"),
  `// Made by packaging/art/make.mjs from brand/: change it there.
namespace Maison.Setup
{
    static class Art
    {
        public const string Logo = "${shape("maison.svg")}";
        public const string Mark = "${shape("mark.svg")}";
    }
}
`,
);
fs.rmSync(tmp, { recursive: true, force: true });
