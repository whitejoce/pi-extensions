import assert from "node:assert/strict";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, KeybindingsManager, TUI_KEYBINDINGS, setKeybindings } from "@earendil-works/pi-tui";
import { renderScriptCall, renderScriptResult, sourcePreview, type ScriptTheme } from "./render.js";
import type { RunScriptDetails } from "./result.js";

initTheme("dark", false);
const bindings = new KeybindingsManager({ ...TUI_KEYBINDINGS,
  "app.tools.expand": { defaultKeys: "ctrl+o", description: "Expand tool output" } });
setKeybindings(bindings);
const theme: ScriptTheme = { fg: (_color, text) => text, bold: text => text };
const script = "$name = '中文任务'\nGet-ScheduledTask -TaskName $name\n'done'";
const details: RunScriptDetails = {
  shell: "powershell", scriptPath: "C:\\scripts\\任务.ps1", checkPassed: true, exitCode: 0, durationMs: 4700,
  ...sourcePreview(script), displayOutput: "done", notices: [],
  warnings: [{ message: "not resolved without module autoload" }],
};
const result = { content: [{ type: "text", text: "Syntax check passed\nowner PID 22112\nOutput log: example.log\nwarnings: missing module" }], details };
const plain = (expanded: boolean, width = 100) => renderScriptResult(result, { expanded }, theme,
  { args: { path: details.scriptPath } }).render(width).map(stripTerminalSequences).join("\n");
const expanded = plain(true);
assert.match(expanded, /1 │ \$name/);
assert.match(expanded, /2 │ Get-ScheduledTask/);
assert.match(expanded, /exit 0 · 4\.7s/);
assert.match(expanded, /done/);
assert.doesNotMatch(expanded, /owner PID|Output log:|warnings:|Syntax check passed/);
assert.match(plain(false), /Get-ScheduledTask/);
assert.match(plain(false), /done/, "successful output stays visible before Ctrl+O");
const bounded = { content: [], details: { ...details,
  ...sourcePreview(Array.from({ length: 30 }, (_, i) => `Write-Output '脚本-${i + 1}'`).join("\n")),
  displayOutput: Array.from({ length: 30 }, (_, i) => `输出-${i + 1}`).join("\n"), notices: ["notice-marker"],
} };
for (const width of [10, 24, 48, 100]) {
  const rows = renderScriptResult(bounded, { expanded: false }, theme).render(width);
  assert.ok(rows.every(line => visibleWidth(line) <= width));
  const shown = rows.map(stripTerminalSequences).join("\n");
  assert.match(shown, /more\s+lines/);
  assert.match(shown, /输出-1/);
  assert.match(shown, /输出-30/);
  assert.doesNotMatch(shown, /输出-15/);
  assert.match(shown.replace(/\n/g, ""), /notice-marker/);
}
const full = renderScriptResult(bounded, { expanded: true }, theme).render(100).map(stripTerminalSequences).join("\n");
assert.match(full, /脚本-30/);
assert.match(full, /输出-15/);
assert.doesNotMatch(full, /more lines/);
bindings.setUserBindings({ "app.tools.expand": "alt+o" });
assert.match(renderScriptResult(bounded, { expanded: false }, theme).render(100).map(stripTerminalSequences).join("\n"), /alt\+o to expand/);
bindings.setUserBindings({});
const injected = renderScriptResult(bounded, { expanded: false }, theme, {
  keyHint(key, description) {
    assert.equal(key, "app.tools.expand");
    return `HOST-KEY ${description}`;
  },
}).render(100).map(stripTerminalSequences).join("\n");
assert.equal(injected.match(/HOST-KEY to expand/g)?.length, 2, "host hints cover source and output omissions");
assert.doesNotMatch(injected, /ctrl\+o|alt\+o/, "a separate package instance cannot replace the host's keys");
for (const width of [10, 24, 48, 100]) {
  const lines = renderScriptResult(result, { expanded: true }, theme).render(width);
  assert.ok(lines.every(line => visibleWidth(line) <= width), `every rendered row fits ${width} columns`);
}
const windowsSource = "if ($true) {\r\n\t'中文'\r\n}";
const windowsResult = renderScriptResult({ content: [], details: { ...details, ...sourcePreview(windowsSource) } },
  { expanded: true }, theme).render(48).map(stripTerminalSequences).join("\n");
assert.doesNotMatch(windowsResult, /[\r\t]/, "display-only CRLF/tab formatting cannot move the terminal cursor");
assert.match(windowsResult, /2 │    '中文'/);
assert.equal(sourcePreview(windowsSource).scriptSource, windowsSource, "formatting does not rewrite captured source");
const call = renderScriptCall({ script }, theme, { expanded: true }).render(100).map(stripTerminalSequences).join("\n");
assert.match(call, /run-script \(powershell\)/);
assert.doesNotMatch(call, /\$name/);
const partial = renderScriptResult({ content: [], details: { ...details, displayOutput: "Download: latest" } },
  { expanded: true, isPartial: true }, theme).render(100).map(stripTerminalSequences).join("\n");
assert.equal(partial.match(/running\.\.\./g)?.length, 1);
assert.match(partial, /Download: latest/);
assert.match(partial, /Get-ScheduledTask/);
const failure = renderScriptResult({ ...result, isError: true,
  details: { ...details, exitCode: 1, displayOutput: "error-marker", notices: ["retry-advice"] } },
  { expanded: true }, theme).render(100).join("\n");
assert.match(failure, /error-marker/);
assert.match(failure, /retry-advice/);
const logWarning = renderScriptResult({ content: [], details: { ...details, logWarning: "disk unavailable" } },
  { expanded: false }, theme).render(100).join("\n");
assert.match(logWarning, /log warning/, "collapsed successful results still signal log problems");
const legacy = renderScriptResult({ content: [{ type: "text", text: "Execution old\n--- output ---\nlegacy-output" }],
  details: { shell: "powershell", scriptPath: "old.ps1", checkPassed: true, exitCode: 0 } },
  { expanded: true }, theme, { args: { script: "'historical-inline-script'" } }).render(100).map(stripTerminalSequences).join("\n");
assert.match(legacy, /historical-inline-script/);
assert.match(legacy, /legacy-output/);
assert.doesNotMatch(legacy, /Execution old/);
const oldProgress = renderScriptResult({ content: [{ type: "text", text: "--- output ---\n" +
  "Download: [#a12b 1MiB/2MiB(50%) CN:1 DL:1MiB ETA:1s]\r" +
  "Download: [#a12b 2MiB/2MiB(100%) CN:1 DL:1MiB ETA:0s]" }],
  details: { shell: "powershell", scriptPath: "old.ps1", checkPassed: true, exitCode: 0 } },
  { expanded: true }, theme).render(100).join("\n");
assert.match(oldProgress, /100%/);
assert.doesNotMatch(oldProgress, /50%/);
const largeSource = sourcePreview("'line'\n".repeat(200));
assert.equal(largeSource.scriptSourceTruncated, true);
assert.ok(largeSource.scriptSource.split("\n").length <= 120);
const crOnlySource = Array.from({ length: 180 }, (_, i) => `'line-${i + 1}'`).join("\r");
const crPreview = sourcePreview(crOnlySource);
assert.equal(crPreview.scriptSourceTruncated, true, "CR-only scripts cannot bypass the 120-line display limit");
assert.equal(crPreview.scriptSource.split("\r").length, 120);
const crCall = renderScriptCall({ script: "# comment\rWrite-Output 'title'\r'next'" }, theme)
  .render(100).map(stripTerminalSequences).join("\n");
assert.match(crCall, /run-script \(powershell\)/);
assert.doesNotMatch(crCall, /Write-Output|next|\r/, "inline source appears in its own numbered section, without a duplicate title preview");
console.log("script result renders captured, bounded source and concise output without process metadata");
