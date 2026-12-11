import { randomUUID } from "node:crypto";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { EXTENSION_USAGE_ENTRY, readUsageFact, type Currency } from "./usage.js";
import { readUsagePricing } from "./pricing.js";

type EntryWriter = Pick<ExtensionAPI, "appendEntry">;
type UsageWriter = Pick<ExtensionAPI, "appendUsage">;
export interface Expense {
  id?: string;
  source: string;
  kind: string;
  amount: number;
  currency: Currency;
  provider?: string;
  model?: string;
}

/** Fixed service fees carry currency and identity, without invented token usage. */
export function recordExpense(pi: EntryWriter, expense: Expense): string {
  if (!expense.source.trim() || !expense.kind.trim() || !Number.isFinite(expense.amount) || expense.amount < 0 ||
    !["USD", "CNY"].includes(expense.currency)) throw new Error("Invalid extension expense");
  const id = expense.id ?? randomUUID();
  if (!id) throw new Error("Expense id must not be empty");
  pi.appendEntry(EXTENSION_USAGE_ENTRY, { ...expense, id, version: 1 });
  return id;
}

/** Auxiliary model calls record native Pi UsageEntry values (USD + optional original-currency pricing snapshot), including billed error/abort replies. */
export function recordModelUsage(pi: UsageWriter, source: string, model: Model<any>, response: AssistantMessage): void {
  if (!source.trim()) throw new Error("Model usage source must not be empty");
  const provider = response.provider || model.provider;
  const modelId = response.model || model.id;
  const fact = readUsageFact({ type: "usage", currency: "USD", provider, model: modelId,
    responseModel: response.responseModel, usage: response.usage });
  if (fact && (fact.usage.totalTokens > 0 || fact.usage.cost.total > 0)) {
    const extensionPricing = readUsagePricing(response.usage);
    const noteParts = [
      fact.responseModel && fact.responseModel !== modelId ? fact.responseModel : undefined,
      response.stopReason && response.stopReason !== "stop" ? response.stopReason : undefined,
    ].filter((part): part is string => Boolean(part));
    const usage = extensionPricing ? { ...fact.usage, extensionPricing } : fact.usage;
    pi.appendUsage({
      kind: source,
      provider,
      model: modelId,
      usage,
      ...(noteParts.length ? { note: noteParts.join(" · ") } : {}),
    });
  }
}
