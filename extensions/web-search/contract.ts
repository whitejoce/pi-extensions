/** Mode-specific runtime guidance and compact, actionable error text. */
import type { RoutingPolicy } from "./routing.js";

export const autoConcurrencyError = "Auto runs one web_search at a time. Wait for the current search result before starting another.";
export const fixedConcurrencyError = "Fixed mode allows at most two concurrent web searches.";

export function providerChoiceError(providers: string[]): string {
  return `Choose exactly one provider: ${providers.map(id => JSON.stringify(id)).join(" or ")}.`;
}

export function routingContract(policy: RoutingPolicy, available: string[]): string {
  if (policy.mode === "fixed") {
    return `Fixed provider: ${policy.single}. Omit provider; independent, non-duplicate searches may run concurrently (maximum two).`;
  }
  if (available.length <= 1) {
    return `Only ${available[0] ?? "no provider"} is available; provider may be omitted. Run one web_search at a time.`;
  }
  return "provider is required when multiple providers are available and names exactly one source. Run one web_search at a time. Inspect the result before refining or switching. Cross-checking uses separate sequential calls; semantic replanning requires another agent turn.";
}
