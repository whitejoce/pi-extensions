import { contentText, type AssistantMessage, type Model, type SimpleStreamOptions, type ThinkingLevel } from "@earendil-works/pi-ai";
import {
  buildSessionContext,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { recordModelUsage } from "./billing.js";

type SessionModel = { provider: string; modelId: string } | null;

/** Resolve against Pi's current model/branch; no separate model registry or credential store. */
export function commandModel(ctx: ExtensionContext, fallback?: SessionModel): Model<any> | undefined {
  // A catalog refresh can replace a selected model's price/capacity metadata.
  if (ctx.model) return ctx.modelRegistry.find(ctx.model.provider, ctx.model.id);
  const selected = fallback === undefined
    ? buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId()).model
    : fallback;
  return selected ? ctx.modelRegistry.find(selected.provider, selected.modelId) : undefined;
}

/** Compatibility export; native USD usage retains any original-currency pricing metadata. */
export function recordSummaryUsage(pi: Pick<ExtensionAPI, "appendUsage">, model: Model<any>, response: AssistantMessage): void {
  recordModelUsage(pi, "auto-summary", model, response);
}

export interface CommandCallOptions {
  reasoning?: ThinkingLevel;
}

/** One auxiliary request; prompt policy stays with the command, billing stays here. */
export async function completeCommand(
  pi: Pick<ExtensionAPI, "appendUsage">,
  registry: Pick<ExtensionContext["modelRegistry"], "streamSimple">,
  model: Model<any>, prompt: string, maxTokens: number, signal: AbortSignal, source = "auto-summary",
  extraOptions?: CommandCallOptions,
): Promise<AssistantMessage> {
  signal.throwIfAborted();
  const options: SimpleStreamOptions = extraOptions?.reasoning
    ? { maxTokens, signal, reasoning: extraOptions.reasoning }
    : { maxTokens, signal };
  // The public simple stream resolves auth, baseUrl and virtual routing, and caps routed budgets.
  const response = await registry.streamSimple(model, {
    messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
  }, options).result();
  recordModelUsage(pi, source, model, response);
  return response;
}

export const assistantText = (message: AssistantMessage): string => contentText(message.content, "\n");

/** Each command owns its own pending operation; release only after its call has settled. */
export function commandOperation(pi: ExtensionAPI, navigationWarning: string) {
  let pending: AbortController | undefined;
  const timers = new WeakMap<AbortController, ReturnType<typeof setTimeout>>();
  const timedOutControllers = new WeakSet<AbortController>();
  const clearTimer = (controller: AbortController) => {
    const timer = timers.get(controller);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(controller);
    }
  };
  pi.on("session_shutdown", () => pending?.abort());
  const preventNavigation = (_event: unknown, ctx: ExtensionContext) => {
    if (!pending) return undefined;
    ctx.ui.notify(navigationWarning, "warning");
    return { cancel: true };
  };
  pi.on("session_before_switch", preventNavigation);
  pi.on("session_before_fork", preventNavigation);
  pi.on("session_before_tree", preventNavigation);
  return {
    isPending: () => pending !== undefined,
    begin(timeoutMs?: number): AbortController {
      if (pending) throw new Error("Command already has a pending model request");
      const controller = new AbortController();
      pending = controller;
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        const timer = setTimeout(() => {
          timedOutControllers.add(controller);
          controller.abort();
        }, timeoutMs);
        timer.unref?.();
        timers.set(controller, timer);
        controller.signal.addEventListener("abort", () => clearTimer(controller), { once: true });
      }
      return controller;
    },
    didTimeout: (controller: AbortController): boolean => timedOutControllers.has(controller),
    finish(controller: AbortController): void {
      clearTimer(controller);
      if (pending === controller) pending = undefined;
    },
  };
}
