import assert from "node:assert/strict";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { scriptOutputSchema, scriptResult, type RunScriptDetails } from "./result.js";

const base: RunScriptDetails = { shell: "powershell", scriptPath: "C:\\scripts\\中文.ps1", checkPassed: true };
for (const details of [
  { ...base, phase: "execution", exitCode: 0, durationMs: 12, scriptSource: "'original script'", displayOutput: "done", notices: [] },
  { ...base, phase: "execution", exitCode: 1, warnings: [{ line: 1, col: 3, message: "unknown", severity: "warning" }] },
  { ...base, phase: "execution", exitCode: null, timedOut: true, fullOutputPath: "C:\\logs\\output.txt", logWarning: "log full" },
  { ...base, phase: "syntax", checkPassed: false, hint: "read before edit", diagnostics: [{ line: 2, message: "bad syntax", severity: "error" }] },
  { ...base, phase: "blocked", checkPassed: false },
] satisfies RunScriptDetails[]) {
  const result = scriptResult("状态与输出", details, details.exitCode !== 0);
  const json = JSON.parse(JSON.stringify(result.structuredContent));
  validateToolArguments({ name: "result", description: "test", parameters: scriptOutputSchema }, {
    type: "toolCall", id: "test", name: "result", arguments: json,
  });
  assert.deepEqual(json, result.structuredContent, "the contract is JSON serializable without losing fields");
  assert.equal(result.structuredContent.output, result.content[0].text);
  assert.equal(result.structuredContent.ok, details.exitCode === 0 && details.checkPassed && !details.timedOut);
  assert.equal(result.structuredContent.retained_output, details.checkPassed && "displayOutput" in details ? details.displayOutput : "");
  assert.equal(result.details, details, "native UI details remain available");
  assert.equal(result.structuredContent.timedOut, details.timedOut ?? false);
  assert.equal(result.structuredContent.truncated, false);
  assert.ok(!("scriptSource" in result.structuredContent), "UI source is not duplicated into model-facing structured content");
  assert.ok(!("displayOutput" in result.structuredContent), "the stable output contract has one text result");
}
assert.equal(scriptResult("done", base).structuredContent.phase, "execution");
assert.equal(scriptResult("bad", { ...base, checkPassed: false }).structuredContent.phase, "syntax");
const truncated = scriptResult("tail", { ...base, truncation: { truncated: true } as RunScriptDetails["truncation"] });
assert.equal(truncated.structuredContent.truncated, true);
assert.throws(() => validateToolArguments({ name: "result", description: "test", parameters: scriptOutputSchema }, {
  type: "toolCall", id: "invalid", name: "result", arguments: { ...truncated.structuredContent, phase: "invalid" },
}));
console.log("run-script structured result contract tests passed");
