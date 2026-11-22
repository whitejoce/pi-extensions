import type { ApiError } from "./response.js";
import type { FetchResult, SearchResult, XSearchCitation } from "./types.js";

export type ServiceOperation = "search" | "fetch";
export type DriverCapability = "web_search" | "web_fetch" | "discover" | "x_search";
export type ProviderHealthStatus = "healthy" | "cooldown" | "quota_exhausted";

export interface ProviderHealth {
  status: ProviderHealthStatus;
  latencyMs?: number;
  lastError?: string;
  checkedAt?: number;
  cooldownUntil?: number;
}

export interface SearchOptions {
  provider?: string;
  tag?: string;
  zone?: "cn" | "intl";
  language?: string;
  params?: Record<string, unknown>;
}

export type XDateWindow = "24h" | "7d" | "30d" | "any";

export interface XSearchOptions {
  model?: string;
  allowedHandles?: readonly string[];
  excludedHandles?: readonly string[];
  dateWindow?: XDateWindow;
  fromDate?: string;
  toDate?: string;
  imageUnderstanding?: boolean;
  now?: number;
}

export interface XSearchParsed {
  summary: string;
  citations: XSearchCitation[];
}

/** Request authentication belongs to the adapter (header, query or JSON body). */
export interface ProviderRequest {
  path: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: unknown;
}

export interface SearchAdapter {
  readonly id: string;
  readonly driver?: string;
  readonly label: string;
  readonly defaultBaseUrl: string;
  readonly requireHttps: boolean;
  /** Lower values win; adding a provider must not change existing priorities. */
  readonly autoPriority: number;
  /** Declared capabilities served by this driver. */
  readonly capabilities?: readonly DriverCapability[];
  readonly capabilitiesSummary?: string;
  /** Dedicated Pi tool registered when an instance of this driver is enabled. */
  readonly dedicatedTool?: string;
  /** Unknown prices are null, never zero. Prices may differ by operation. */
  readonly priceCny: Readonly<Record<ServiceOperation, number | null>>;
  /** Optional for proprietary-only drivers (e.g. xAI X Search). */
  readonly search?: {
    request(query: string, count: number, apiKey: string, options?: SearchOptions): ProviderRequest;
    parse(value: unknown): SearchResult[];
  };
  /** A search-only provider need not implement page extraction. */
  readonly fetch?: {
    request(url: string, apiKey: string): ProviderRequest;
    parse(value: unknown): FetchResult;
  };
  /** Optional AnySearch-style capability catalog endpoint. */
  readonly discover?: {
    request(domains: readonly string[], apiKey: string): ProviderRequest;
  };
  /** Optional proprietary X Search operation (xAI /v1/responses). */
  readonly xSearch?: {
    request(query: string, apiKey: string, options?: XSearchOptions): ProviderRequest;
    parse(value: unknown): XSearchParsed;
  };
  httpError(status: number, text: string, headers: Headers): ApiError;
  networkError(error: unknown): ApiError;
}

export function adapterCapabilities(adapter: Pick<SearchAdapter, "id" | "driver" | "capabilities" | "search" | "fetch" | "discover" | "xSearch">): DriverCapability[] {
  if (adapter.capabilities?.length) return [...adapter.capabilities];
  const caps: DriverCapability[] = [];
  if (adapter.search) caps.push("web_search");
  if (adapter.fetch) caps.push("web_fetch");
  if (adapter.discover || adapter.driver === "anysearch" || adapter.id === "anysearch") caps.push("discover");
  if (adapter.xSearch) caps.push("x_search");
  return caps;
}

export function adapterSupports(adapter: Pick<SearchAdapter, "id" | "driver" | "capabilities" | "search" | "fetch" | "discover" | "xSearch">, capability: DriverCapability): boolean {
  return adapterCapabilities(adapter).includes(capability);
}
