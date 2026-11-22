import assert from "node:assert/strict";
import { ScriptOutput } from "./output.js";

const progress = (id: string, percent: number) => `Download: [#${id} 13MiB/17MiB(${percent}%) CN:1 DL:77KiB ETA:51s]`;
const fixtures: Array<[string, string]> = [
  ["alpha\rbravo\rfinal\r", "final"],
  ["中文\r\nnext\r\n", "中文\nnext\n"],
  ["ordinary\n\nordinary\n", "ordinary\n\nordinary\n"],
  ["\x1b[32m中文\r\x1b[0m\nnext", "\x1b[32m中文\x1b[0m\nnext"],
  ["old\r\x1b[32mnew\x1b[0m", "\x1b[32mnew\x1b[0m"],
  [[progress("a12b", 63), progress("a12b", 78), progress("a12b", 100)].join("\r"), progress("a12b", 100)],
  [["start", progress("a12b", 63), "", progress("a12b", 78), "", progress("a12b", 100), "done"].join("\r\n"),
    ["start", progress("a12b", 100), "done"].join("\n")],
  [[progress("a12b", 63), progress("a12b", 78), progress("c34d", 90), "done"].join("\n"),
    [progress("a12b", 78), progress("c34d", 90), "done"].join("\n")],
  [[progress("a12b", 63), "ERROR: connection reset", progress("a12b", 78)].join("\n"),
    [progress("a12b", 63), "ERROR: connection reset", progress("a12b", 78)].join("\n")],
  [[progress("a12b", 63), "", "ordinary"].join("\n"), [progress("a12b", 63), "", "ordinary"].join("\n")],
];
for (const [raw, expected] of fixtures) {
  for (const size of [1, 2, 7, raw.length]) {
    const buffer = new ScriptOutput();
    for (let offset = 0; offset < raw.length; offset += size) buffer.append(raw.slice(offset, offset + size));
    assert.equal(buffer.text, expected, `chunk size ${size}: ${JSON.stringify(raw)}`);
    assert.equal(buffer.truncated, false);
  }
}
const stream = new ScriptOutput();
stream.append("first\r");
assert.equal(stream.text, "first", "a trailing CR alone does not erase the visible state");
stream.append("\nsecond\r");
assert.equal(stream.text, "first\nsecond");
stream.append("last");
assert.equal(stream.text, "first\nlast");

const repetitive = new ScriptOutput(256);
for (let i = 0; i < 10000; i++) repetitive.append(progress("a12b", i % 101) + "\n\n");
assert.equal(repetitive.text.trimEnd(), progress("a12b", 9999 % 101));
assert.equal(repetitive.truncated, false, "coalesced progress is not lost ordinary output");

const bounded = new ScriptOutput(20);
bounded.append("x".repeat(40) + "🙂tail");
assert.ok(bounded.text.length <= 20);
assert.ok(bounded.text.endsWith("🙂tail"));
assert.equal(bounded.truncated, true);
const unicode = new ScriptOutput(6);
unicode.append("abc🙂tail");
assert.equal(unicode.text, "🙂tail");
assert.throws(() => new ScriptOutput(0));
console.log("script output preserves CRLF, stream chunks, diagnostics and bounded progress presentation");
