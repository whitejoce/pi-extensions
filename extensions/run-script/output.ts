import { stripTerminalSequences } from "@earendil-works/pi-tui";

const DEFAULT_LIMIT = 256 * 1024;

/** A bounded presentation buffer, independent of raw process output and disk logs.
 * CR replaces the current line; CRLF remains a newline, including across chunks.
 * Only consecutive, identified aria2 download updates are coalesced. */
export class ScriptOutput {
  private history = "";
  private current = "";
  private carriage = false;
  private carriageStyle = "";
  private escape = "";
  private progress?: { id: string; text: string };
  private gaps = "";
  private dropped = false;
  constructor(private limit = DEFAULT_LIMIT) {
    if (!Number.isSafeInteger(limit) || limit < 2) throw new Error("Invalid presentation buffer limit");
  }
  private tail(text: string): string {
    if (text.length <= this.limit) return text;
    this.dropped = true;
    const tail = text.slice(-this.limit);
    return /^[\uDC00-\uDFFF]/.test(tail) ? tail.slice(1) : tail;
  }
  private identity(line: string): string | undefined {
    return /^\s*(?:Download:\s*)?\[#([a-f\d]+)\s[^\r\n]*\(\d+(?:\.\d+)?%\)[^\r\n]*\b(?:CN|DL|ETA):/i
      .exec(stripTerminalSequences(line))?.[1].toLowerCase();
  }
  private flushProgress() {
    if (!this.progress) return;
    this.history = this.tail(this.history + this.progress.text + "\n" + this.gaps);
    this.progress = undefined;
    this.gaps = "";
  }
  private commit() {
    const id = this.identity(this.current);
    if (id) {
      if (this.progress && this.progress.id !== id) this.flushProgress();
      this.progress = { id, text: this.current };
      this.gaps = "";
    } else if (this.progress && !this.current.trim()) {
      this.gaps = this.tail(this.gaps + this.current + "\n");
    } else {
      this.flushProgress();
      this.history = this.tail(this.history + this.current + "\n");
    }
    this.current = "";
  }
  append(text: string) {
    let input = this.escape + text;
    this.escape = "";
    // Color sequences can be split between pipe chunks. SGR changes style, not
    // cursor position, so it must not turn a pending CRLF into an overwrite.
    const incomplete = /\x1b(?:\[[\d;:]*)?$/.exec(input);
    if (incomplete && incomplete[0].length <= 128) {
      this.escape = incomplete[0];
      input = input.slice(0, incomplete.index);
    }
    for (const part of input.split(/(\r|\n|\x1b\[[\d;:]*m)/)) {
      if (!part) continue;
      if (/^\x1b\[[\d;:]*m$/.test(part)) {
        this.current = this.tail(this.current + part);
        if (this.carriage) this.carriageStyle = this.tail(this.carriageStyle + part);
      } else if (part === "\r") this.carriage = true;
      else if (part === "\n") { this.commit(); this.carriage = false; this.carriageStyle = ""; }
      else {
        if (this.carriage) { this.current = this.carriageStyle; this.carriage = false; this.carriageStyle = ""; }
        this.current = this.tail(this.current + part);
      }
    }
  }
  get text(): string {
    const replaces = this.progress && this.identity(this.current) === this.progress.id;
    return this.tail(this.history + (this.progress && !replaces
      ? this.progress.text + "\n" + this.gaps : "") + this.current);
  }
  get truncated(): boolean { return this.dropped; }
}
