import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition, generateDiffString, generateUnifiedPatch, initTheme, keyHint, keyText, type Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { createEnhancedTools } from "./tools.js";
import { generateDisplayDiff, normalizedEditResult } from "./render.js";

const native = createEditToolDefinition(process.cwd());
const render = normalizedEditResult(native.renderResult)!;
const theme = { fg: (_slot: string, text: string) => text, bold: (text: string) => text } as Theme;
const context = () => ({
  args: { path: "中文🙂.go", edits: [] }, toolCallId: "render", state: {}, cwd: process.cwd(),
  invalidate() {}, lastComponent: undefined, executionStarted: true, argsComplete: true,
  isPartial: false, expanded: true, showImages: false, isError: false, durationMs: 1, outputPad: 1,
  keyHint, keyText,
});
const resultFor = (diff: string) => ({ content: [{ type: "text" as const, text: "success" }],
  details: { diff, patch: "unchanged-patch", firstChangedLine: 3 } });

for (const appearance of ["dark", "light"]) {
  initTheme(appearance, false);
  for (const [label, before] of [
    ["LF", 'func run() {\n\tif ready {\n\t\treturn\n\t}\n}\n'],
    ["CRLF", 'func run() {\r\n\tif ready {\r\n\t\treturn\r\n\t}\r\n}\r\n'],
    ["mixed/BOM", '\uFEFFfunc run() {\r\n\tif ready {\n\t\treturn\r\n\t}\n}\r\n'],
  ]) {
    const ending = before.includes("\r\n") ? "\r\n" : "\n";
    const after = before.replace("\t\treturn", '\t\tfmt.Println("中文🙂 e\u0301")' + ending + "\t\treturn");
    const expected = generateDiffString(before.replace(/\r\n/g, "\n"), after.replace(/\r\n/g, "\n"));
    const actual = generateDisplayDiff(before, after);
    assert.deepEqual(actual, expected, `${appearance}/${label}`);
    assert.doesNotMatch(actual.diff, /\r/);
    assert.match(actual.diff, /中文🙂 e\u0301/);
    const oldResult = resultFor(generateDiffString(before, after).diff);
    const savedDiff = oldResult.details.diff;
    for (const expanded of [true, false]) {
      for (const width of [24, 100]) {
        const nativeLines = native.renderResult!(resultFor(expected.diff), { expanded, isPartial: false }, theme, context()).render(width);
        const lines = render(oldResult, { expanded, isPartial: false }, theme, context()).render(width);
        assert.deepEqual(lines, nativeLines, "native ANSI colors and row count match LF, including historical results");
        assert.ok(lines.every(line => visibleWidth(line) <= width));
      }
    }
    assert.equal(oldResult.details.diff, savedDiff, "rendering leaves stored CRLF diff untouched");
    assert.equal(oldResult.details.patch, "unchanged-patch");
    const shown = render(oldResult, { expanded: true, isPartial: false }, theme, context()).render(100)
      .map(stripTerminalSequences).join("\n");
    assert.doesNotMatch(shown, /\r|\t/);
  }
  const nativeRead = createReadToolDefinition(process.cwd());
  const nativeWrite = createWriteToolDefinition(process.cwd());
  const enhanced = createEnhancedTools(process.cwd());
  const source = '\uFEFFfunc main() {\r\n\tfmt.Println("中文🙂 e\u0301")\r\n}\r\n';
  const readResult = { content: [{ type: "text" as const, text: source }], details: {} };
  const readRows = enhanced.read.renderResult!(readResult, { expanded: true, isPartial: false }, theme, context()).render(48);
  assert.deepEqual(readRows, nativeRead.renderResult!(readResult, { expanded: true, isPartial: false }, theme, context()).render(48));
  const writeContext = { ...context(), args: { path: "中文🙂.go", content: source } };
  const writeRows = enhanced.write.renderCall!(writeContext.args, theme, writeContext).render(48);
  assert.deepEqual(writeRows, nativeWrite.renderCall!(writeContext.args, theme, { ...writeContext }).render(48));
  for (const rows of [readRows, writeRows]) {
    const text = rows.map(stripTerminalSequences).join("\n");
    assert.doesNotMatch(text, /\r|\ufffd/);
    assert.match(text, /中文🙂 e\u0301/);
    assert.ok(rows.every(line => visibleWidth(line) <= 48));
  }
  const error = { content: [{ type: "text" as const, text: "Invalid UTF-8 in 中文.go" }], details: undefined, isError: true };
  const errorContext = { ...context(), isError: true };
  assert.deepEqual(render(error, { expanded: true, isPartial: false }, theme, errorContext).render(48),
    native.renderResult!(error, { expanded: true, isPartial: false }, theme, { ...errorContext }).render(48));
}

// Exercise real read/edit/write adapters on temporary fixtures; no project files are edited.
const directory = await mkdtemp(join(tmpdir(), "pi-diff-render-"));
try {
  for (const [index, before] of ["a\r\nb\r\n", "\uFEFF中文🙂\r\nb\n", "中文 e\u0301\nb\n"].entries()) {
    const path = join(directory, `${index}-中文.go`);
    const after = before.replace("b", "新行🙂");
    await writeFile(path, Buffer.from(before, "utf8"));
    const tools = createEnhancedTools(directory);
    const ctx = { cwd: directory } as Parameters<typeof tools.edit.execute>[4];
    await tools.read.execute("read", { path }, undefined, undefined, ctx);
    const result = await tools.edit.execute("edit", { path, edits: [{ oldText: "b", newText: "新行🙂" }] }, undefined, undefined, ctx);
    assert.deepEqual(await readFile(path), Buffer.from(after, "utf8"), "BOM, EOLs and Unicode on disk are preserved");
    assert.equal(result.details!.patch, generateUnifiedPatch(path, before, after), "patch remains byte-faithful");
    assert.equal(result.details!.diff, generateDisplayDiff(before, after).diff);
  }
} finally { await rm(directory, { recursive: true, force: true }); }
console.log("edit display preserves native colors/row counts across LF, CRLF, mixed endings, BOM, tabs and Unicode; disk/patch bytes unchanged");
