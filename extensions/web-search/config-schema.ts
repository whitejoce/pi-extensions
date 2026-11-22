/** Pure configuration types and validation; safe to share with offline demos. */
import { getDriver } from "./registry.js";
import { DEFAULT_XAI_MODEL } from "./providers/xai.js";
import type { XDateWindow } from "./provider.js";
import { builtinSearchProviders, defaultPolicy, parseRouting, type RoutingPolicy } from "./routing.js";

export const providerModes = ["auto", "deepseek", "anysearch"] as const;
export type ProviderMode = typeof providerModes[number];
export type ProviderId = Exclude<ProviderMode, "auto">;
export type AnySearchTier = "free" | "developer" | "custom";
export interface AnySearchLimits { tier: AnySearchTier; dailyRequests: number; qps: number }
export const anysearchPresets = {
  free: { tier: "free", dailyRequests: 1000, qps: 20 },
  developer: { tier: "developer", dailyRequests: 2000, qps: 20 },
} as const satisfies Record<string, AnySearchLimits>;
export type AnySearchPlan = { tier: "free" | "developer" } |
  { tier: "custom"; dailyRequests: number; qpsPerKey: number };
export type AuthReference = { source: "pi"; providerId: string } | { source: "web-search"; credentialId: string };
export interface ProviderSettings { enabled: boolean; baseUrl: string; auth: AuthReference }
export const searchCount = { min: 1, max: 10, default: 5 } as const;
export const isSearchCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= searchCount.min && value <= searchCount.max;

export const xDateWindows: readonly XDateWindow[] = ["24h", "7d", "30d", "any"];
export interface XaiProviderSettings extends ProviderSettings {
  model: string;
  allowedHandles: string;
  dateWindow: XDateWindow;
  imageUnderstanding: boolean;
}

export interface CustomProviderSettings extends ProviderSettings {
  driver: "deepseek" | "anysearch" | "xai";
  label?: string;
  searchCount?: number;
  plan?: AnySearchPlan;
  model?: string;
  allowedHandles?: string;
  dateWindow?: XDateWindow;
  imageUnderstanding?: boolean;
}

export interface WebSearchSettings {
  version: 1;
  routing: RoutingPolicy;
  providers: {
    deepseek: ProviderSettings & { searchCount: number };
    anysearch: ProviderSettings & { plan: AnySearchPlan };
    xai: XaiProviderSettings;
  };
  customProviders?: Record<string, CustomProviderSettings>;
}

export class ConfigurationError extends Error {
  constructor(message: string) { super(message); this.name = "ConfigurationError"; }
}
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const positiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function defaultSettings(): WebSearchSettings {
  return {
    version: 1,
    routing: defaultPolicy(),
    providers: {
      deepseek: { enabled: true, baseUrl: "https://api.deepseek.com", auth: { source: "pi", providerId: "deepseek" }, searchCount: searchCount.default },
      anysearch: { enabled: true, baseUrl: "https://api.anysearch.com", auth: { source: "web-search", credentialId: "anysearch" }, plan: { tier: "free" } },
      xai: { enabled: false, baseUrl: "https://api.x.ai", auth: { source: "pi", providerId: "xai" }, model: DEFAULT_XAI_MODEL, allowedHandles: "", dateWindow: "7d", imageUnderstanding: true },
    },
  };
}

export function limitsFor(plan: AnySearchPlan): AnySearchLimits {
  return plan.tier === "custom" ? { tier: "custom", dailyRequests: plan.dailyRequests, qps: plan.qpsPerKey } : { ...anysearchPresets[plan.tier] };
}

export function planFor(limits: AnySearchLimits): AnySearchPlan {
  if (!positiveInteger(limits.dailyRequests) || !positiveInteger(limits.qps)) throw new ConfigurationError("AnySearch budgets must be positive safe integers");
  if (limits.tier === "custom") return { tier: "custom", dailyRequests: limits.dailyRequests, qpsPerKey: limits.qps };
  if (!(limits.tier in anysearchPresets)) throw new ConfigurationError("Invalid AnySearch tier");
  const preset = anysearchPresets[limits.tier];
  if (limits.dailyRequests !== preset.dailyRequests || limits.qps !== preset.qps) throw new ConfigurationError("AnySearch preset and budget disagree");
  return { tier: limits.tier };
}

function fail(path: string): never { throw new ConfigurationError(`Invalid web_search.json field: ${path}`); }
function rejectSecrets(value: unknown, path = "root"): void {
  if (Array.isArray(value)) { value.forEach((item, i) => rejectSecrets(item, `${path}[${i}]`)); return; }
  if (!isRecord(value)) return;
  for (const [name, item] of Object.entries(value)) {
    // Do not repeat arbitrary user-supplied names or values in errors.
    if (/^(?:api[_-]?key|key|token|authorization|secret)$/i.test(name)) throw new ConfigurationError("Inline credentials are not allowed in web_search.json; use an auth reference");
    rejectSecrets(item, path);
  }
}

function parseAuth(auth: unknown, path: string): AuthReference {
  if (!isRecord(auth)) fail(path);
  const field = auth.source === "pi" ? "providerId" : auth.source === "web-search" ? "credentialId" : undefined;
  if (!field || typeof auth[field] !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(auth[field] as string) ||
    Object.keys(auth).some(key => key !== "source" && key !== field)) fail(path);
  return auth.source === "pi" ? { source: "pi", providerId: auth.providerId as string } : { source: "web-search", credentialId: auth.credentialId as string };
}

function parsePlan(plan: unknown, path: string): AnySearchPlan {
  if (!isRecord(plan)) fail(path);
  if (plan.tier === "free" || plan.tier === "developer") {
    if (Object.keys(plan).some(key => key !== "tier")) fail(`${path} (preset contains custom fields)`);
    return { tier: plan.tier };
  }
  if (plan.tier === "custom" && positiveInteger(plan.dailyRequests) && positiveInteger(plan.qpsPerKey) &&
    Object.keys(plan).every(key => ["tier", "dailyRequests", "qpsPerKey"].includes(key))) {
    return { tier: "custom", dailyRequests: plan.dailyRequests, qpsPerKey: plan.qpsPerKey };
  }
  fail(path);
}

function parseBaseProviderFields(supplied: Record<string, unknown>, target: ProviderSettings, path: string): void {
  if (supplied.enabled !== undefined) {
    if (typeof supplied.enabled !== "boolean") fail(`${path}.enabled`);
    target.enabled = supplied.enabled;
  }
  if (supplied.baseUrl !== undefined) {
    if (typeof supplied.baseUrl !== "string" || !supplied.baseUrl.trim()) fail(`${path}.baseUrl`);
    target.baseUrl = supplied.baseUrl;
  }
  if (supplied.auth !== undefined) {
    target.auth = parseAuth(supplied.auth, `${path}.auth`);
  }
}

function parseXaiFields(supplied: Record<string, unknown>, target: Pick<XaiProviderSettings, "model" | "allowedHandles" | "dateWindow" | "imageUnderstanding">, path: string): void {
  if (supplied.model !== undefined) {
    if (typeof supplied.model !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(supplied.model.trim())) fail(`${path}.model`);
    target.model = supplied.model.trim();
  }
  if (supplied.allowedHandles !== undefined) {
    if (typeof supplied.allowedHandles !== "string" || supplied.allowedHandles.length > 512) fail(`${path}.allowedHandles`);
    target.allowedHandles = supplied.allowedHandles.trim();
  }
  if (supplied.dateWindow !== undefined) {
    if (typeof supplied.dateWindow !== "string" || !xDateWindows.includes(supplied.dateWindow as XDateWindow)) fail(`${path}.dateWindow`);
    target.dateWindow = supplied.dateWindow as XDateWindow;
  }
  if (supplied.imageUnderstanding !== undefined) {
    if (typeof supplied.imageUnderstanding !== "boolean") fail(`${path}.imageUnderstanding`);
    target.imageUnderstanding = supplied.imageUnderstanding;
  }
}

export function parseSettings(raw: unknown): WebSearchSettings {
  if (!isRecord(raw)) fail("root");
  rejectSecrets(raw);
  if (raw.version !== 1) fail("version (expected 1)");
  if (Object.hasOwn(raw, "provider")) fail("provider (unsupported; configure routing instead)");
  if (raw.providers !== undefined && !isRecord(raw.providers)) fail("providers");
  const settings = defaultSettings();
  const providersMap = raw.providers as Record<string, unknown> | undefined;

  for (const id of ["deepseek", "anysearch", "xai"] as const) {
    const supplied = providersMap?.[id];
    if (supplied === undefined) continue;
    if (!isRecord(supplied)) fail(`providers.${id}`);
    const provider = settings.providers[id];
    parseBaseProviderFields(supplied, provider, `providers.${id}`);
    if (id === "deepseek" && supplied.searchCount !== undefined) {
      if (!isSearchCount(supplied.searchCount)) fail("providers.deepseek.searchCount (expected an integer from 1 to 10)");
      settings.providers.deepseek.searchCount = supplied.searchCount;
    }
    if (id === "anysearch" && supplied.plan !== undefined) {
      settings.providers.anysearch.plan = parsePlan(supplied.plan, "providers.anysearch.plan");
    }
    if (id === "xai") {
      parseXaiFields(supplied, settings.providers.xai, "providers.xai");
    }
  }

  // Optional factory instances: providers.<customId> declaring `driver: "deepseek" | "anysearch" | "xai"`.
  const searchCapableIds: string[] = [...builtinSearchProviders];
  if (providersMap) {
    for (const [id, supplied] of Object.entries(providersMap)) {
      if (id === "deepseek" || id === "anysearch" || id === "xai") continue;
      if (!isRecord(supplied) || supplied.driver === undefined) continue;
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(id)) fail(`providers.${id}`);
      if (typeof supplied.driver !== "string" || !getDriver(supplied.driver)) fail(`providers.${id}.driver`);
      const driver = supplied.driver as CustomProviderSettings["driver"];
      const baseDriver = getDriver(driver)!;
      const custom: CustomProviderSettings = {
        driver,
        enabled: true,
        baseUrl: baseDriver.defaultBaseUrl,
        auth: driver === "anysearch"
          ? { source: "web-search", credentialId: id }
          : { source: "pi", providerId: id },
        ...(typeof supplied.label === "string" && supplied.label.trim() ? { label: supplied.label.trim().slice(0, 64) } : {}),
        ...(driver === "deepseek" ? { searchCount: searchCount.default } : {}),
        ...(driver === "anysearch" ? { plan: { tier: "free" as const } } : {}),
        ...(driver === "xai" ? { model: DEFAULT_XAI_MODEL, allowedHandles: "", dateWindow: "7d" as const, imageUnderstanding: true } : {}),
      };
      parseBaseProviderFields(supplied, custom, `providers.${id}`);
      if (driver === "deepseek" && supplied.searchCount !== undefined) {
        if (!isSearchCount(supplied.searchCount)) fail(`providers.${id}.searchCount`);
        custom.searchCount = supplied.searchCount;
      }
      if (driver === "anysearch" && supplied.plan !== undefined) {
        custom.plan = parsePlan(supplied.plan, `providers.${id}.plan`);
      }
      if (driver === "xai") {
        parseXaiFields(supplied, custom as Required<Pick<CustomProviderSettings, "model" | "allowedHandles" | "dateWindow" | "imageUnderstanding">>, `providers.${id}`);
      }
      (settings.customProviders ??= {})[id] = custom;
      if (driver !== "xai") searchCapableIds.push(id);
    }
  }

  if (raw.routing !== undefined) {
    try { settings.routing = parseRouting(raw.routing, searchCapableIds); } catch { fail("routing"); }
  }
  return settings;
}
