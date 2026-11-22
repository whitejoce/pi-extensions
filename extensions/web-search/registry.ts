import { adapterSupports, type SearchAdapter } from "./provider.js";
import { anysearch } from "./providers/anysearch.js";
import { deepseek } from "./providers/deepseek.js";
import { xai } from "./providers/xai.js";

/** Core general web-search providers (backward-compatible default Auto/Fixed pool). */
export const providers = { deepseek, anysearch } as const satisfies Record<string, SearchAdapter>;

/** Full protocol driver catalog (general search + proprietary platforms). */
export const drivers = { deepseek, anysearch, xai } as const satisfies Record<string, SearchAdapter>;

export type SearchProvider = keyof typeof providers;
export type DriverId = keyof typeof drivers;
export type ProviderMode = SearchProvider | "auto";

export function orderedProviders(): SearchAdapter[] {
  return Object.values(providers).sort((a, b) => a.autoPriority - b.autoPriority || a.id.localeCompare(b.id));
}

export function orderedDrivers(): SearchAdapter[] {
  return Object.values(drivers).sort((a, b) => a.autoPriority - b.autoPriority || a.id.localeCompare(b.id));
}

export function getDriver(driverId: string): SearchAdapter | undefined {
  return Object.hasOwn(drivers, driverId) ? drivers[driverId as DriverId] : undefined;
}

/** Instantiate an adapter bound to a specific instance id/label from a registered protocol driver. */
export function createProviderAdapter(driverId: string, instanceId: string, label?: string, autoPriority?: number): SearchAdapter {
  const base = getDriver(driverId);
  if (!base) throw new Error(`Unknown search driver: ${driverId}`);
  if (instanceId === base.id && !label && autoPriority === undefined) return base;
  return {
    ...base,
    id: instanceId,
    driver: base.driver ?? base.id,
    label: label?.trim() || `${base.label} (${instanceId})`,
    autoPriority: autoPriority ?? base.autoPriority + 1,
    capabilities: adapterSupports(base, "x_search")
      ? ["x_search"]
      : [...(base.capabilities ?? [])],
  };
}
