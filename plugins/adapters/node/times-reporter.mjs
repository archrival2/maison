// The node adapter's per-file times (maison run --shards): a node --test reporter beside the usual spec output
// that prints "maison-time FILE Nms" for each top-level test as it ends (Maison sums a file's lines). Not once at the
// end of the run: --test-force-exit can end the process before a reporter's last output.
import path from "node:path";
export default async function* times(source) {
  for await (const ev of source) {
    if ((ev.type === "test:pass" || ev.type === "test:fail") && ev.data.nesting === 0 && ev.data.file)
      yield `maison-time ${path.relative(process.cwd(), ev.data.file).split(path.sep).join("/")} ${Math.round(ev.data.details?.duration_ms ?? 0)}ms\n`;
  }
}
