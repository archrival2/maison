// Text that reaches a terminal. Job output, worker names and versions, agents' text: what a repository, a worker
// or an agent wrote must not drive the terminal it is shown in (set the clipboard, rewrite the screen, hide a failure
// behind a carriage return, make a link that says one thing and goes elsewhere). Maison adds no colour of its own.

// ESC sequences: CSI (ESC [ ... final), OSC (ESC ] ... BEL or ESC \), DCS/SOS/PM/APC (ESC P|X|^|_ ... ESC \), and any
// other two-character escape; then every other control character but tab and newline. A sequence without its end on
// the same line loses only its start, and so do the one-character forms (0x80 to 0x9f, which are also in "”" read in the
// wrong encoding): without that the rest is plain text, and dropping the text could hide a failure.
const SEQ = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b\n]*\x1b\\|\x1b[@-_]?/g;
const CTRL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** `s` with every terminal control sequence and control character removed, but tabs and newlines. */
export function terminalSafe(s: string): string {
  return s.replace(SEQ, "").replace(CTRL, "");
}
