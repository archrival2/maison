// A stand-in for ImageMagick's magick, for the plugin guide's test: answers the version and the probes as the real
// one does, and "makes" a thumbnail by copying the input with a header line. FAKE_MAGICK_NO_WEBP: no WebP delegate.
import fs from "node:fs";
const a = process.argv.slice(2);
if (a[0] === "-version") {
  console.log("Version: ImageMagick 7.1.1-43 Q16-HDRI x64 (fake) https://imagemagick.org");
} else if (a.includes("gradient:")) {
  console.log("32x24");
} else if (a.includes("xc:red")) {
  if (process.env.FAKE_MAGICK_NO_WEBP) {
    console.error("magick: no encode delegate for this image format `WEBP' @ error/constitute.c/WriteImage/1412.");
    process.exit(1);
  }
  console.log("WEBP 8x8");
} else {
  const out = a.at(-1);
  const size = a[a.indexOf("-thumbnail") + 1];
  fs.writeFileSync(out, Buffer.concat([Buffer.from(`thumbnail ${size}\n`), fs.readFileSync(a[0])]));
}
