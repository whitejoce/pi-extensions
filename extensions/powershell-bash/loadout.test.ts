import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// Exercise Pi's public SDK without touching the real session, credentials or network.
const cwd = await mkdtemp(join(tmpdir(), "pi-loadout-test-"));
const builtins = ["read", "bash", "edit", "write"];
try {
  const modelRuntime = await ModelRuntime.create({ modelsPath: null,
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    allowModelNetwork: false, refreshOnCreate: false });
  const model = modelRuntime.getModels()[0];
  assert.ok(model, "the installed Pi has static models for an offline session");
  for (const scenario of ["fresh", "restored", "settings", "defaults", "modifier", "excluded", "removed", "opt-in", "opt-in-modifier", "minus"] as const) {
    const sessionManager = SessionManager.inMemory(cwd);
    if (scenario !== "fresh") sessionManager.appendMessage({ role: "system", content: "test fixture",
      toolsAdded: builtins.map(name => ({ name, description: name, parameters: Type.Object({}) })), timestamp: Date.now() });
    if (scenario === "removed") sessionManager.appendMessage({ role: "system", content: "explicit removal",
      toolsRemoved: [{ name: "run-script" }], timestamp: Date.now() });
    const settingsManager = SettingsManager.inMemory(scenario === "settings" ? { defaultTools: ["+run-script"] }
      : scenario === "defaults" ? { defaultTools: builtins } : {});
    const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
    await loader.reload();
    const { session } = await createAgentSession({ cwd, agentDir: cwd, modelRuntime, model, sessionManager,
      settingsManager, resourceLoader: loader,
      ...(["modifier", "excluded", "opt-in-modifier"].includes(scenario) ? { tools: ["+run-script"] } : {}),
      ...(scenario === "minus" ? { tools: ["-run-script"] } : {}),
      ...(scenario === "excluded" ? { excludeTools: ["run-script"] } : {}),
      customTools: [{ name: "run-script", label: "fixture", description: "fixture only", parameters: Type.Object({}),
        defaultActive: !scenario.startsWith("opt-in"),
        async execute() { throw new Error("the fixture must not execute"); } }] });
    try {
      const active = session.getActiveToolNames();
      const registered = session.getAllTools().some(tool => tool.name === "run-script");
      assert.equal(registered, scenario !== "excluded", scenario);
      assert.equal(active.includes("run-script"), !["excluded", "removed", "opt-in", "minus"].includes(scenario), scenario);
      for (const name of builtins) assert.ok(active.includes(name), `${scenario}: preserves ${name}`);
    } finally { session.dispose(); }
  }
} finally { await rm(cwd, { recursive: true, force: true }); }
console.log("Pi 1.4 restores historical tools and adds unseen default-active tools; opt-in, removals and CLI restrictions remain effective");
