import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { registerHarnessDiagnostics, executionObserver, executionGuidelines, toolAvailability } from "../shared/harness-diagnostics.js";
import type { ExecutionState } from "../run-script/execution.js";

const handlers = new Map<string, Array<(...args: any[]) => any>>();
const entries: any[] = [];
const notices: string[] = [];
let registry: any[] = [{ name: "bash", exposure: "direct" }, { name: "gateway", exposure: "model-only" }];
let active = ["bash", "gateway"];
let command: any;
const pi = { on: (name: string, fn: any) => handlers.set(name, [...handlers.get(name) ?? [], fn]),
  registerCommand: (_name: string, value: any) => { command = value; },
  getAllTools: () => registry, getActiveTools: () => active,
  appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
} as any;
const ctx = { ui: { notify: (text: string) => notices.push(text) }, sessionManager: { getEntries: () => entries } } as any;
const emit = async (name: string, event: any = {}) => {
  let result: any;
  for (const fn of handlers.get(name) ?? []) result = await fn(event, ctx);
  return result;
};
registerHarnessDiagnostics(pi);
await emit("session_start");
assert.equal(toolAvailability(pi).find(t => t.name === "gateway")!.callable, false);
const emitBeforeStart = async () => {
  const sections: Record<string, string> = {};
  const result = await emit("before_agent_start", { systemPrompt: "original", systemPromptOptions: { sections } });
  assert.equal(result, undefined, "harness diagnostics must mutate systemPromptOptions.sections without forcing systemPrompt");
  return sections.harness;
};
let prompt = await emitBeforeStart();
assert.match(prompt, /^Harness \(this turn\):/);
assert.match(prompt, /run-script registered=false, active=false, nested=false/);
assert.match(prompt, /explicitly syntax-check/);
assert.doesNotMatch(prompt, /LASTEXITCODE|Cleanup|Format-Table/);
assert.match(executionGuidelines.join("\n"), /immediately save \$LASTEXITCODE/);
assert.match(executionGuidelines.join("\n"), /accept only documented exit codes/);
assert.equal(entries.length, 1);
await emitBeforeStart();
assert.equal(entries.length, 1, "identical tool snapshots are deduplicated");
registry = [...registry, { name: "run-script", exposure: "deferred" }];
prompt = await emitBeforeStart();
assert.match(prompt, /registered=true, active=false, nested=true/);
await command.handler("tools", ctx);
assert.match(notices.at(-1)!, /run-script: registered=yes, active=false, nested=true/);
assert.deepEqual(active, ["bash", "gateway"], "diagnostics never activate tools");
registry = registry.map(t => t.name === "run-script" ? { ...t, exposure: "direct" } : t);
await command.handler("tools", ctx);
assert.match(notices.at(-1)!, /--tools \+run-script/);
assert.deepEqual(active, ["bash", "gateway"]);
active = [...active, "run-script"];
const activePrompt = await emitBeforeStart();
assert.match(activePrompt, /run-script registered=true, active=true, nested=true/);
assert.doesNotMatch(activePrompt, /If unavailable/);
assert.equal(entries.filter(e => e.customType === "harness-tools").length, 3);
await command.handler("tools", ctx);
assert.doesNotMatch(notices.at(-1)!, /--tools \+run-script/);

const state: ExecutionState = { id: "operation-a", startedAt: "2026-10-21T01:00:00Z", elapsedMs: 12,
  phase: "owner_started", ownerPid: 100, cleanup: { requested: false, scope: "windows-job", result: "not_requested" } };
const observe = executionObserver(pi, ctx, "bash", "call-a");
observe(state);
await command.handler("execution operation-a", ctx);
assert.match(notices.at(-1)!, /No terminal observation/);
observe({ ...state, phase: "finished", status: "timed_out", cleanup: { ...state.cleanup, requested: true, result: "owner_exited" } });
await command.handler("execution operation-a", ctx);
assert.match(notices.at(-1)!, /timed_out/);
assert.match(notices.at(-1)!, /does not prove nothing ran/);
assert.doesNotMatch(notices.at(-1)!, /No terminal observation/);
const count = entries.length;
await emit("session_start");
observe(state);
assert.equal(entries.length, count, "late old-session completions do not pollute the new session");
entries.push({ type: "custom", customType: "execution-status", data: { version: 1, execution: { id: "malformed" } } });
await command.handler("execution malformed", ctx);
assert.match(notices.at(-1)!, /没有对应/);
const broken = { ...pi, appendEntry() { throw new Error("disk full"); } };
const brokenObserver = executionObserver(broken, ctx, "bash");
const noticeCount = notices.length;
assert.doesNotThrow(() => { brokenObserver(state); brokenObserver(state); });
assert.equal(notices.length, noticeCount + 1, "audit failure warns once and does not fail the operation");

// Regression (Pi 1.9.0): user extensions run before builtin:codemode; mutating systemPromptOptions.sections
// must preserve <codemode> (and section-level diffing) instead of setting forceSystemPrompt.
const packageDir = process.argv[2];
if (packageDir?.endsWith("pi-coding-agent")) {
  const { buildSystemPrompt, buildSystemPromptState } = await import(pathToFileURL(join(packageDir, "dist/core/system-prompt.js")).href);
  const { createCodemodeExtension } = await import(pathToFileURL(join(packageDir, "dist/extensions/codemode/index.js")).href);
  const { ExtensionRunner } = await import(pathToFileURL(join(packageDir, "dist/core/extensions/runner.js")).href);
  const tempDir = await mkdtemp(join(tmpdir(), "pi-sections-compat-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  try {
    const settingsManager = SettingsManager.inMemory({
      extensions: [join(process.cwd(), "powershell-bash.ts"), join(process.cwd(), "web-search.ts")],
      codemode: { mode: "on", inlineBudget: 0 },
    }, { projectTrusted: true });
    const loader = new DefaultResourceLoader({
      cwd: tempDir, agentDir: tempDir, settingsManager,
      noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
      extensionFactories: [{ name: "codemode", factory: createCodemodeExtension(), builtin: true }],
    });
    await loader.reload();
    const loaded = loader.getExtensions();
    assert.deepEqual(loaded.errors, []);
    const modelRuntime = await ModelRuntime.create({
      modelsPath: null, credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
      allowModelNetwork: false, refreshOnCreate: false,
    });
    const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, tempDir, SessionManager.inMemory(tempDir), modelRuntime, settingsManager);
    const mockTools = [
      { name: "read", description: "Read file", parameters: { type: "object", properties: {} }, exposure: "direct" },
      { name: "run-script", description: "Run script", parameters: { type: "object", properties: {} }, exposure: "direct" },
      { name: "codemode", description: "Run JS", parameters: { type: "object", properties: {} }, exposure: "model-only" },
      { name: "mcp__docs__search", description: "Search docs", parameters: { type: "object", properties: {} },
        exposure: "deferred", namespace: { name: "docs", description: "Documentation search" } },
    ];
    runner.bindCore({
      sendMessage() {}, sendUserMessage() {}, appendEntry() {}, appendUsage() {},
      setSessionName() {}, getSessionName: () => undefined, setLabel() {},
      getActiveTools: () => ["read", "run-script", "codemode"], getAllTools: () => mockTools,
      setActiveTools() {}, refreshTools() {}, getCommands: () => [],
      setModel: async () => false, getThinkingLevel: () => "off", setThinkingLevel() {}, compact() {},
      getSettings: () => ({ codemode: { mode: "on", inlineBudget: 0 } }),
      getMcpServers: () => [], registerMcpServer: async () => ({ name: "" }), removeMcpServer: async () => {},
    }, {
      waitForIdle: async () => {}, newSession: async () => ({ cancelled: false }),
      fork: async () => ({ cancelled: false }), navigateTree: async () => ({ cancelled: false }),
      switchSession: async () => ({ cancelled: false }), reload: async () => {},
    });
    const before = await runner.emitBeforeAgentStart({ messageType: "user", prompt: "check" }, {
      cwd: tempDir, selectedTools: ["read", "run-script", "codemode"],
      toolSnippets: { read: "read", codemode: "run scripts" }, toolGuidelines: {}, promptGuidelines: [],
      sections: {}, contextFiles: [], skills: [],
    });
    assert.equal(before.systemPromptOptions.forceSystemPrompt, undefined, "extensions must not forceSystemPrompt");
    const builtState = buildSystemPromptState(before.systemPromptOptions);
    assert.ok(builtState.sections, "structured system prompt sections remain intact");
    const rendered = buildSystemPrompt(before.systemPromptOptions);
    assert.match(rendered, /<harness>[\s\S]*Harness \(this turn\):[\s\S]*<\/harness>/);
    assert.match(rendered, /<web_search>[\s\S]*Web Search[\s\S]*<\/web_search>/);
    assert.match(rendered, /<codemode>[\s\S]*docs: Documentation search[\s\S]*<\/codemode>/);
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    await rm(tempDir, { recursive: true, force: true });
  }
}
console.log("tool availability snapshots, prompt fallback, execution diagnostics and lifecycle guards passed");
