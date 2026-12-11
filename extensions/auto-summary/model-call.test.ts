import assert from "node:assert/strict";
import type { AssistantMessage, AssistantMessageEventStream, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, UsageRecord } from "@earendil-works/pi-coding-agent";
import { assistantText, commandModel, commandOperation, completeCommand } from "../shared/model-call.js";

const model = { provider: "new-api", id: "test", maxTokens: 100, contextWindow: 4096 } as Model<any>;
const entries: UsageRecord[] = [];
const pi = { appendUsage: (record: UsageRecord) => entries.push(record) } as unknown as ExtensionAPI;
const stream = (result: () => Promise<AssistantMessage>) => ({ result }) as AssistantMessageEventStream;
const response = (stopReason: "stop" | "error" | "aborted"): AssistantMessage => ({
  role: "assistant", provider: model.provider, model: model.id, stopReason,
  content: [{ type: "text", text: "第一行" }, { type: "thinking", thinking: "private" }, { type: "text", text: "第二行" }],
  usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 6,
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 } },
}) as AssistantMessage;

for (const stopReason of ["stop", "error", "aborted"] as const) {
  const signal = new AbortController().signal;
  let calls = 0;
  const registry = {
    streamSimple(selected: Model<any>, context: any, options: any) {
      assert.equal(this, registry, "the registry method keeps its receiver");
      calls++;
      assert.equal(selected, model);
      assert.deepEqual(context.messages[0].content, [{ type: "text", text: "prompt" }]);
      assert.deepEqual(options, { maxTokens: 64, signal }, "Pi owns request auth, headers and routing");
      return stream(async () => response(stopReason));
    },
  };
  const result = await completeCommand(pi, registry, model, "prompt", 64, signal);
  assert.equal(calls, 1, "no automatic retry, including error replies");
  assert.equal(result.stopReason, stopReason);
  assert.equal(entries.at(-1)?.kind, "auto-summary");
  assert.equal(entries.at(-1)?.note, stopReason === "stop" ? undefined : stopReason);
  assert.equal(assistantText(result), "第一行\n第二行");
}

const cancelled = new AbortController();
cancelled.abort();
await assert.rejects(completeCommand(pi, {
  streamSimple: () => { throw new Error("must not call a pre-aborted request"); },
}, model, "prompt", 64, cancelled.signal), /abort/i);

const before = entries.length;
let thrownCalls = 0;
await assert.rejects(completeCommand(pi, {
  streamSimple: () => stream(async () => { thrownCalls++; throw new Error("native auth failure"); }),
}, model, "prompt", 64, new AbortController().signal), /native auth failure/);
assert.equal(thrownCalls, 1);
assert.equal(entries.length, before, "a thrown request does not fabricate usage");

const during = new AbortController();
await completeCommand(pi, {
  streamSimple: () => stream(async () => { during.abort(); return response("aborted"); }),
}, model, "prompt", 64, during.signal);
assert.equal(entries.length, before + 1, "usage returned on cancellation is recorded before settlement");

await completeCommand(pi, {
  streamSimple: () => stream(async () => ({ ...response("stop"), provider: "routed-usd", model: "resolved-model",
    responseModel: "concrete-model", usage: { ...response("stop").usage,
      cost: { ...response("stop").usage.cost, total: 3, totalFromProvider: true } } })),
}, model, "prompt", 64, new AbortController().signal);
assert.equal(entries.at(-1)?.provider, "routed-usd");
assert.equal(entries.at(-1)?.model, "resolved-model");
assert.equal(entries.at(-1)?.note, "concrete-model", "preserve concrete responseModel in native note without replacing the requested identity");
assert.equal(entries.at(-1)?.usage.cost.totalFromProvider, true);
assert.equal(entries.at(-1)?.usage.cost.total, 3, "use billed total even when estimated components add to a different amount");

assert.equal(commandModel({ model, modelRegistry: { find: () => model } } as unknown as ExtensionContext), model);
const fresh = { ...model, contextWindow: 8192 };
assert.equal(commandModel({ model, modelRegistry: { find: () => fresh } } as unknown as ExtensionContext), fresh, "auxiliary commands use current registry parameters");
let lookup: string[] = [];
const fallback = commandModel({ modelRegistry: {
  find(provider: string, id: string) { lookup = [provider, id]; return model; },
} } as unknown as ExtensionContext, { provider: "new-api", modelId: "test" });
assert.equal(fallback, model);
assert.deepEqual(lookup, ["new-api", "test"]);
assert.equal(commandModel({} as ExtensionContext, null), undefined);

const events = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
const notices: string[] = [];
const operation = commandOperation({ on(name: string, fn: any) { events.set(name, fn); } } as ExtensionAPI, "pending");
const ctx = { ui: { notify(text: string) { notices.push(text); } } } as ExtensionContext;
const first = operation.begin();
assert.throws(() => operation.begin(), /pending/);
for (const event of ["session_before_switch", "session_before_fork", "session_before_tree"]) {
  assert.deepEqual(events.get(event)!({}, ctx), { cancel: true });
}
events.get("session_shutdown")!({}, ctx);
assert.equal(first.signal.aborted, true);
assert.equal(operation.isPending(), true, "shutdown waits for the request to settle");
operation.finish(first);
const second = operation.begin();
operation.finish(first);
assert.equal(operation.isPending(), true, "late finalizers cannot release another operation");
operation.finish(second);
assert.equal(events.get("session_before_switch")!({}, ctx), undefined);
assert.equal(notices.length, 3);

// Timeout watchdog aborts a hung command operation and distinguishes timeout from user cancel.
const timedOp = commandOperation({ on() {} } as unknown as ExtensionAPI, "pending");
const timedCtrl = timedOp.begin(25);
await new Promise(resolve => setTimeout(resolve, 60));
assert.equal(timedCtrl.signal.aborted, true);
assert.equal(timedOp.didTimeout(timedCtrl), true);
timedOp.finish(timedCtrl);
const userCancelCtrl = timedOp.begin(5000);
userCancelCtrl.abort();
assert.equal(timedOp.didTimeout(userCancelCtrl), false);
timedOp.finish(userCancelCtrl);

console.log("shared command model, billing and lifecycle tests passed");
