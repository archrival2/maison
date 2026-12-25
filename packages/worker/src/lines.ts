/**
 * A program's output as whole lines. It comes in chunks that end anywhere, and stdout and stderr take turns: the
 * unfinished line of each is kept until its rest arrives.
 */
export class LineCutter {
  private rest = { stdout: "", stderr: "" };
  constructor(private line: (l: string) => void) {}

  feed(data: string, from: "stdout" | "stderr" = "stdout") {
    const lines = (this.rest[from] + data).split(/\r?\n/);
    this.rest[from] = lines.pop()!;
    for (const l of lines) this.line(l);
    // Output without line ends (a progress bar) isn't collected forever.
    if (this.rest[from].length > 65_536) this.flush(from);
  }

  /** The program ended: what is left is a line too. */
  end() {
    this.flush("stdout");
    this.flush("stderr");
  }

  private flush(from: "stdout" | "stderr") {
    if (this.rest[from]) this.line(this.rest[from]);
    this.rest[from] = "";
  }
}
