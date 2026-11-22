/** Auto delegates provider choice to the agent; Fixed pins one provider. */
export const builtinSearchProviders = ["deepseek", "anysearch"] as const;
export type BuiltinProviderId = typeof builtinSearchProviders[number];
export type ProviderId = string;
export const searchModes = ["auto", "fixed"] as const;
export type SearchMode = typeof searchModes[number];

export interface RoutingPolicy {
  mode: SearchMode;
  order: ProviderId[];
  single: ProviderId;
  recovery: "stop" | "next";
}

export const defaultPolicy = (): RoutingPolicy => ({
  mode: "auto",
  order: [...builtinSearchProviders],
  single: "deepseek",
  recovery: "stop",
});

export function routingFor(settings: { routing?: RoutingPolicy }): RoutingPolicy {
  return structuredClone(settings.routing ?? defaultPolicy());
}

export function parseRouting(value: unknown, validProviders: readonly string[] = builtinSearchProviders): RoutingPolicy {
  const p = value as RoutingPolicy;
  if (
    !p || typeof p !== "object" ||
    !searchModes.includes(p.mode) ||
    !Array.isArray(p.order) || !p.order.length || p.order.length > validProviders.length ||
    new Set(p.order).size !== p.order.length ||
    p.order.some(id => typeof id !== "string" || !validProviders.includes(id)) ||
    typeof p.single !== "string" || !validProviders.includes(p.single) ||
    !["stop", "next"].includes(p.recovery) ||
    Object.keys(p).some(key => !["mode", "order", "single", "recovery"].includes(key))
  ) {
    throw new Error("Invalid web_search.json routing");
  }
  return structuredClone(p);
}

export function rotateRoutingOrder(order: readonly string[], direction: -1 | 1): string[] {
  const arr = [...order];
  if (arr.length < 2) return arr;
  if (direction > 0) {
    const first = arr.shift()!;
    arr.push(first);
  } else {
    const last = arr.pop()!;
    arr.unshift(last);
  }
  return arr;
}

export const providerLabel = (id: string) =>
  id === "deepseek" ? "DeepSeek" : id === "anysearch" ? "AnySearch" : id === "xai" ? "xAI (X Search)" : id;

export const modeLabel = (mode: SearchMode) => mode[0].toUpperCase() + mode.slice(1);
export const policyProviders = (p: RoutingPolicy): ProviderId[] => p.mode === "fixed" ? [p.single] : [...p.order];
export const samePolicy = (a: RoutingPolicy, b: RoutingPolicy) => JSON.stringify(a) === JSON.stringify(b);
export const policySummary = (p: RoutingPolicy) => p.mode === "auto"
  ? `Auto · ${policyProviders(p).map(providerLabel).join(" + ")}`
  : `Fixed · ${providerLabel(p.single)}`;
export const modeDescriptions = { auto: "Agent flexibly switches providers for the best result", fixed: "Always use the specified provider" };
