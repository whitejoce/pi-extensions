/**
 * Search / Fetch / Discovery / Proprietary driver client for the web-search extension.
 *
 * DeepSeek billing: 5 CNY per 1000 successful calls (0.005/call); AnySearch & xAI
 * pricing is unknown and never generates a fictional expense. Retries: 408/429/5xx
 * are retried with backoff, other 4xx are not.
 *
 * ConfigurationRepository reads standalone JSON or the documented defaults.
 * JSON credentials explicitly reference Pi auth or the read-only standalone store.
 * The API key is never included in errors, logs, or tool details.
 */
import { randomUUID } from "node:crypto";
import { ApiError, validateUrl } from "./response.js";
import { orderedProviders, type ProviderMode } from "./registry.js";
import {
  adapterSupports,
  type DriverCapability,
  type ProviderHealth,
  type ProviderRequest,
  type SearchAdapter,
  type SearchOptions,
  type XDateWindow,
  type XSearchOptions,
} from "./provider.js";
import { JsonTransport } from "./transport.js";
import { ConfigurationRepository, selectedProvider, type LoadedConfiguration } from "./config-store.js";
import { parseCapabilities, type Capability } from "./capabilities.js";
import { builtinSearchProviders, defaultPolicy, policyProviders, routingFor, type RoutingPolicy } from "./routing.js";
import { ConfigurationError, isSearchCount, searchCount, type XaiProviderSettings } from "./config-schema.js";
import { providerEndpoints } from "./endpoint.js";
import { fingerprint } from "./local-files.js";
import { apiErrorText, safeApiError } from "./errors.js";
import { fixedConcurrencyError, routingContract } from "./contract.js";
import { DEFAULT_XAI_MODEL, normalizeHandles } from "./providers/xai.js";
import type { FetchResult, SearchDetails, XSearchDetails } from "./types.js";
export { ApiError, validateUrl } from "./response.js";
export { PRICE_PER_CALL_CNY } from "./providers/deepseek.js";
export type { SearchProvider, ProviderMode } from "./registry.js";
export type { SearchResult, FetchResult, SearchDetails, XSearchDetails, XSearchCitation } from "./types.js";

const DEFAULT_DAILY_LIMIT = 300;
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX_ENTRIES = 50;
const CACHE_MAX_BYTES = 16 * 1024 * 1024;
const COOLDOWN_MS = 30_000;

export interface ClientStats {
  billed: number;
  estimatedCostCny: number | null;
  cacheHits: number;
  retries: number;
  lastError: string | null;
  dailyLimit: number;
  dailyBilled: number;
  dailyPending: number;
  day: string;
  knownCostCny: number;
  unknownCalls: number;
  byProvider: Record<string, { calls: number; knownCostCny: number; unknownCalls: number }>;
}

export interface ServiceCharge { id: string; kind: "search" | "fetch"; amountCny: number; provider: string }

export interface ConnectionTestResult {
  ok: boolean;
  provider: string;
  latencyMs?: number;
  status?: number;
  message: string;
  health: ProviderHealth;
}

/** Daily call limit reached; the message is model- and user-facing. */
export class LimitError extends Error {
  constructor(limit: number) {
    super(`web-search daily limit reached (${limit} successful nonempty or pending calls in this Pi process). Raise PI_WEBSEARCH_DAILY_LIMIT or retry tomorrow.`);
    this.name = "LimitError";
  }
}

/** Session cache with TTL, entry count and an approximate UTF-16 byte budget. */
class TtlCache<T> {
  private map = new Map<string, { at: number; value: T; bytes: number }>();
  private bytes = 0;
  constructor(
    private ttlMs = CACHE_TTL_MS,
    private maxEntries = CACHE_MAX_ENTRIES,
    private now: () => number = Date.now,
  ) {}

  get(key: string): T | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (this.now() - hit.at >= this.ttlMs) {
      this.bytes -= hit.bytes;
      this.map.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key: string, value: T): void {
    const bytes = JSON.stringify(value).length * 2 + key.length * 2;
    if (bytes > CACHE_MAX_BYTES) return;
    this.bytes -= this.map.get(key)?.bytes ?? 0;
    this.map.delete(key);
    this.map.set(key, { at: this.now(), value, bytes });
    this.bytes += bytes;
    while (this.map.size > this.maxEntries || this.bytes > CACHE_MAX_BYTES) {
      const oldest = this.map.keys().next().value as string;
      this.bytes -= this.map.get(oldest)!.bytes;
      this.map.delete(oldest);
    }
  }
}

/** TTL cache for exact query+count repeats; hits cost nothing. */
export class SearchCache extends TtlCache<SearchDetails> {}

export interface ClientOptions {
  provider?: ProviderMode;
  baseUrl?: string;
  apiKey?: string;
  dailyLimit?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Registry injection for offline adapter contract tests, not runtime discovery. */
  adapters?: readonly SearchAdapter[];
  /** Explicit repository or resolved configuration for production and isolated tests. */
  repository?: ConfigurationRepository;
  configuration?: LoadedConfiguration;
}

interface ActiveRoute {
  adapter: SearchAdapter;
  apiKey: string;
  baseUrl: string;
  identity: string;
  credentialSource?: "auth.json" | "web_search_auth.json";
  transport: JsonTransport;
}

interface InflightRequest {
  controller: AbortController;
  promise: Promise<unknown>;
}

export class SearchClient {
  private route?: ActiveRoute;
  private routes = new Map<string, ActiveRoute>();
  private health = new Map<string, ProviderHealth>();
  private knownSearchIds = new Set<string>(builtinSearchProviders);
  private xaiDefaults = new Map<string, Pick<XaiProviderSettings, "model" | "allowedHandles" | "dateWindow" | "imageUnderstanding">>();
  private policy: RoutingPolicy = defaultPolicy();
  private routeEpoch = 0;
  private appliedDeepSeekSearchCount: number = searchCount.default;
  get deepseekSearchCount(): number { return this.appliedDeepSeekSearchCount; }
  get routeRevision(): number { return this.routeEpoch; }
  private metadata = new TtlCache<Capability[]>(60 * 60_000, 20);
  private xResults = new TtlCache<XSearchDetails>(CACHE_TTL_MS, CACHE_MAX_ENTRIES);

  get routingPolicy(): RoutingPolicy { return structuredClone(this.policy); }

  get availableProviders(): string[] {
    if (this.appliedRevision) {
      return policyProviders(this.policy).filter(id => {
        const route = this.routes.get(id);
        return !!route?.apiKey && adapterSupports(route.adapter, "web_search");
      });
    }
    return this.route?.apiKey && adapterSupports(this.route.adapter, "web_search")
      ? [this.route.adapter.id]
      : [];
  }

  get availableSearchProviders(): string[] { return this.availableProviders; }

  private healthyProviders(candidates: readonly string[]): string[] {
    const now = this.now();
    return candidates.filter(id => {
      const h = this.health.get(id);
      if (!h || h.status === "healthy") return true;
      if (h.status === "cooldown" && (h.cooldownUntil ?? 0) <= now) {
        this.health.set(id, { status: "healthy", latencyMs: h.latencyMs, checkedAt: h.checkedAt });
        return true;
      }
      return false;
    });
  }

  providerHealth(id: string): ProviderHealth {
    const h = this.health.get(id);
    if (!h) return { status: "healthy" };
    if (h.status === "cooldown" && (h.cooldownUntil ?? 0) <= this.now()) {
      const reset: ProviderHealth = { status: "healthy", latencyMs: h.latencyMs, checkedAt: h.checkedAt };
      this.health.set(id, reset);
      return reset;
    }
    return { ...h };
  }

  hasCapability(capability: DriverCapability, providerId?: string): boolean {
    if (providerId) {
      const route = this.routes.get(providerId);
      return !!route?.apiKey && adapterSupports(route.adapter, capability);
    }
    for (const route of this.routes.values()) {
      if (route.apiKey && adapterSupports(route.adapter, capability)) return true;
    }
    return false;
  }

  xaiSettingsFor(providerId = "xai") {
    return this.xaiDefaults.get(providerId);
  }

  providerMeta(providerId: string): { id: string; label: string; driver: string } {
    const route = this.routes.get(providerId);
    if (route) {
      return {
        id: route.adapter.id,
        label: route.adapter.label,
        driver: route.adapter.driver ?? route.adapter.id,
      };
    }
    return {
      id: providerId,
      label: providerId === "deepseek" ? "DeepSeek" : providerId === "anysearch" ? "AnySearch" : providerId === "xai" ? "xAI (X Search)" : providerId,
      driver: providerId,
    };
  }

  routingDescription(opts: { xSearchRegistered?: boolean } = {}): string {
    const available = this.availableProviders;
    const mode = this.policy.mode[0].toUpperCase() + this.policy.mode.slice(1);
    const availableFormatted = available.map(id => {
      const meta = this.providerMeta(id);
      const base = id === "deepseek" || id === "anysearch" ? id : `${id} (${meta.label})`;
      const health = this.providerHealth(id);
      return health.status === "healthy" ? base : `${base} [${health.status}]`;
    });
    const recovery = this.policy.mode === "fixed" ? "stop" : this.policy.recovery === "next" ? "next (auto-failover on recoverable service errors)" : "stop";
    const lines = [
      `Web Search — current state (rev ${this.routeEpoch}, informational only)`,
      `Mode: ${mode} | Available: ${availableFormatted.join(", ") || "none"} | Recovery: ${recovery}`,
      routingContract(this.policy, available),
    ];
    const showXSearch = opts.xSearchRegistered ?? this.hasCapability("x_search");
    if (showXSearch) {
      lines.push("Deferred tools: x_search (discover via tool_search for X/Twitter posts, handles, threads).");
    }
    if (!available.length) {
      lines.push("No provider is usable; ask the user to configure web_search.json without inspecting credential files.");
    }
    return lines.join("\n");
  }

  private mode: ProviderMode | (string & {}) | "invalid" = "invalid";
  private reason = "invalid search configuration; no provider selected";
  private configurationError?: ApiError;
  private appliedRevision?: string;
  private operations = 0;
  private fixedSearchActive = 0;
  private switching = false;
  private fetchImpl: typeof fetch;
  readonly repository?: ConfigurationRepository;

  get provider(): string { return this.route?.adapter.id ?? "unavailable"; }
  get providerMode(): ProviderMode | (string & {}) | "invalid" { return this.mode; }
  get selectionReason(): string { return this.reason; }
  get baseUrl(): string { return this.route?.baseUrl ?? ""; }
  get credentialSource(): ActiveRoute["credentialSource"] { return this.route?.credentialSource; }
  get activeOperations(): number { return this.operations; }

  private readonly now: () => number;
  private cache: SearchCache;
  private pages: TtlCache<FetchResult>;
  private daily?: { day: string; billed: number; pending: number };
  private billed = 0;
  private knownCostCny = 0;
  private unknownCalls = 0;
  private totals: ClientStats["byProvider"] = {};
  private cacheHits = 0;
  private retries = 0;
  private lastError: string | null = null;
  private chargeListeners = new Set<(charge: ServiceCharge) => void>();
  private inFlight = new Map<string, InflightRequest>();

  constructor(opts: ClientOptions = {}) {
    this.dailyLimit = opts.dailyLimit ?? resolveDailyLimit();
    this.now = opts.now ?? Date.now;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.cache = new SearchCache(CACHE_TTL_MS, CACHE_MAX_ENTRIES, this.now);
    this.pages = new TtlCache(CACHE_TTL_MS, CACHE_MAX_ENTRIES, this.now);
    this.xResults = new TtlCache(CACHE_TTL_MS, CACHE_MAX_ENTRIES, this.now);
    // Explicit programmatic inputs never cause an implicit read of user configuration.
    const injected = opts.apiKey !== undefined || opts.baseUrl !== undefined || opts.adapters || opts.provider;
    if (opts.configuration || opts.repository || !injected) {
      this.repository = opts.repository ?? (opts.configuration ? undefined : new ConfigurationRepository());
      const config = opts.configuration ?? this.repository!.load();
      try { this.installConfiguration(config); }
      catch (error) { this.recordConfigurationError(error); }
      return;
    }
    const mode = opts.provider ?? "auto";
    try {
      const adapters = [...(opts.adapters ?? orderedProviders())].sort((a, b) => a.autoPriority - b.autoPriority || a.id.localeCompare(b.id));
      for (const a of adapters) {
        if (adapterSupports(a, "web_search")) this.knownSearchIds.add(a.id);
      }
      const adapter = mode === "auto" ? adapters[0] : adapters.find(item => item.id === mode);
      if (!adapter) throw new ConfigurationError("Invalid search provider or empty adapter registry");
      const { baseUrl } = providerEndpoints(adapter, opts.baseUrl ?? adapter.defaultBaseUrl);
      this.mode = mode as ProviderMode;
      this.reason = "explicit programmatic configuration";
      this.route = this.createRoute(adapter, baseUrl, opts.apiKey ?? "", undefined);
      this.routes.set(adapter.id, this.route);
      this.policy = mode === "deepseek" || mode === "anysearch"
        ? { ...defaultPolicy(), mode: "fixed", single: mode }
        : { ...defaultPolicy(), order: adapters.filter(a => adapterSupports(a, "web_search")).map(a => a.id), single: adapter.id };
    } catch (error) {
      this.recordConfigurationError(error);
      return;
    }
    if (!this.route.apiKey) {
      this.lastError = `no ${this.route.adapter.label} API key: provide an explicit key or configure web_search.json credential references`;
    }
  }

  private recordConfigurationError(error: unknown, path = "web_search.json / referenced auth store"): void {
    const message = error instanceof ApiError || error instanceof ConfigurationError ? error.message : "Invalid search configuration";
    this.configurationError = new ApiError(400, `${message}. Check ${path}, then reopen /websearch and Apply, or /reload/restart Pi; no fallback request was sent.`);
    this.lastError = this.configurationError.message;
  }

  private createRoute(adapter: SearchAdapter, baseUrl: string, apiKey: string, credentialSource: ActiveRoute["credentialSource"]): ActiveRoute {
    return Object.freeze({
      adapter,
      baseUrl,
      apiKey,
      credentialSource,
      identity: fingerprint(`${adapter.id}\0${baseUrl}\0${apiKey}`),
      transport: new JsonTransport(adapter, baseUrl, this.fetchImpl, () => { this.retries++; }),
    });
  }

  private installConfiguration(config: LoadedConfiguration): boolean {
    const selected = selectedProvider(config);
    const source = selected.info.credentialSource;
    const next = this.createRoute(
      selected.adapter,
      selected.baseUrl!,
      selected.apiKey!,
      source === "Pi auth" ? "auth.json" : source === "web-search auth" ? "web_search_auth.json" : undefined,
    );

    const activeConfigProviders = config.providers.filter(
      p => p.info.configuration === "configured" && p.info.enabled !== false && p.apiKey && p.baseUrl,
    );
    const nextRouteIdentities = activeConfigProviders.map(p => fingerprint(`${p.adapter.id}\0${p.baseUrl}\0${p.apiKey}`));
    const changed =
      this.route?.identity !== next.identity ||
      this.mode !== config.mode ||
      JSON.stringify(this.policy) !== JSON.stringify(routingFor(config.settings)) ||
      JSON.stringify([...this.routes.values()].map(r => r.identity)) !== JSON.stringify(nextRouteIdentities);

    const prevIdentities = new Map([...this.routes.entries()].map(([id, r]) => [id, r.identity]));
    this.routes = new Map(activeConfigProviders.map(p => [
      p.adapter.id,
      this.createRoute(
        p.adapter,
        p.baseUrl!,
        p.apiKey!,
        p.info.credentialSource === "Pi auth" ? "auth.json" : "web_search_auth.json",
      ),
    ]));
    for (const [id, r] of this.routes) {
      if (prevIdentities.get(id) !== r.identity) {
        this.health.set(id, { status: "healthy" });
      }
    }

    this.knownSearchIds = new Set(builtinSearchProviders);
    this.xaiDefaults.clear();
    for (const p of config.providers) {
      if (adapterSupports(p.adapter, "web_search")) this.knownSearchIds.add(p.info.id);
      if (adapterSupports(p.adapter, "x_search")) {
        this.xaiDefaults.set(p.info.id, {
          model: p.info.model ?? config.settings.providers.xai.model,
          allowedHandles: p.info.allowedHandles ?? "",
          dateWindow: p.info.dateWindow ?? "7d",
          imageUnderstanding: p.info.imageUnderstanding ?? true,
        });
      }
    }

    this.policy = routingFor(config.settings);
    this.appliedDeepSeekSearchCount = config.settings.providers.deepseek.searchCount;
    this.route = next;
    this.mode = config.mode;
    this.reason = `${this.policy.mode}: ${this.availableProviders.join(" → ")}`;
    this.appliedRevision = config.revision;
    this.configurationError = undefined;
    this.lastError = null;
    if (changed) { this.routeEpoch++; this.clearCache(); }
    return changed;
  }

  matchesConfiguration(config: LoadedConfiguration): boolean { return this.appliedRevision === config.revision; }

  /** A short switch gate blocks new requests while disk settings are committed. */
  acquireSwitch(): (() => void) | undefined {
    if (this.switching || this.operations) return;
    this.switching = true;
    return () => { this.switching = false; };
  }

  applyConfiguration(config: LoadedConfiguration): boolean {
    if (!this.switching || this.operations) throw new Error("Provider switch gate is not held");
    return this.installConfiguration(config);
  }

  readonly dailyLimit: number;

  stats(): ClientStats {
    const today = this.today();
    const adapter = this.route?.adapter;
    const unknownPrice = this.unknownCalls > 0 || !adapter || adapter.priceCny.search === null || (!!adapter.fetch && adapter.priceCny.fetch === null);
    return {
      billed: this.billed,
      estimatedCostCny: unknownPrice ? null : this.knownCostCny,
      cacheHits: this.cacheHits,
      retries: this.retries,
      lastError: this.lastError,
      dailyLimit: this.dailyLimit,
      dailyBilled: today.billed,
      dailyPending: today.pending,
      day: today.day,
      knownCostCny: this.knownCostCny,
      unknownCalls: this.unknownCalls,
      byProvider: structuredClone(this.totals),
    };
  }

  clearCache(): void {
    for (const request of this.inFlight.values()) request.controller.abort();
    this.inFlight.clear();
    this.cache = new SearchCache(CACHE_TTL_MS, CACHE_MAX_ENTRIES, this.now);
    this.pages = new TtlCache(CACHE_TTL_MS, CACHE_MAX_ENTRIES, this.now);
    this.metadata = new TtlCache(60 * 60_000, 20, this.now);
    this.xResults = new TtlCache(CACHE_TTL_MS, CACHE_MAX_ENTRIES, this.now);
  }

  onCharge(listener: (charge: ServiceCharge) => void): () => void {
    this.chargeListeners.add(listener);
    return () => { this.chargeListeners.delete(listener); };
  }

  private charge(route: ActiveRoute, kind: ServiceCharge["kind"]): void {
    this.billed++;
    const price = route.adapter.priceCny[kind];
    const total = this.totals[route.adapter.id] ??= { calls: 0, knownCostCny: 0, unknownCalls: 0 };
    total.calls++;
    if (price !== null) {
      this.knownCostCny += price;
      total.knownCostCny += price;
      const charge = { id: randomUUID(), kind, amountCny: price, provider: route.adapter.id };
      for (const listener of this.chargeListeners) listener(charge);
    } else {
      this.unknownCalls++;
      total.unknownCalls++;
    }
  }

  private today() {
    const date = new Date(this.now());
    const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    if (this.daily?.day !== day) this.daily = { day, billed: 0, pending: 0 };
    return this.daily;
  }

  /** Reserve before dispatch so parallel misses cannot all pass the final slot. */
  private currentRoute(): ActiveRoute {
    if (this.switching) throw new ApiError(409, "Search configuration is being applied; retry after it completes");
    if (this.configurationError) throw this.configurationError;
    if (!this.route?.apiKey) throw new ApiError(401, `web-search is not configured: ${this.lastError}`);
    return this.route;
  }

  private reserve(): (charged: boolean) => void {
    const bucket = this.today();
    if (this.dailyLimit > 0 && bucket.billed + bucket.pending >= this.dailyLimit) throw new LimitError(this.dailyLimit);
    bucket.pending++;
    let settled = false;
    return charged => {
      if (settled) return;
      settled = true;
      bucket.pending--;
      if (charged) bucket.billed++;
    };
  }

  /** Share one network request among identical concurrent calls without coupling caller aborts. */
  private async coalesce<T>(key: string, signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    let entry = this.inFlight.get(key);
    if (!entry) {
      const controller = new AbortController();
      entry = { controller, promise: Promise.resolve() };
      const current = entry;
      this.inFlight.set(key, current);
      const workSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000), ...(signal ? [signal] : [])]);
      current.promise = work(workSignal)
        .finally(() => {
          if (this.inFlight.get(key) === current) this.inFlight.delete(key);
        });
      void current.promise.catch(() => {});
    } else if (signal) {
      if (signal.aborted) entry.controller.abort(signal.reason);
      else signal.addEventListener("abort", () => entry!.controller.abort(signal.reason), { once: true });
    }
    return entry.promise as Promise<T>;
  }

  private async inFixedSlot<T>(work: () => Promise<T>): Promise<T> {
    const fixed = this.policy.mode === "fixed";
    if (fixed && this.fixedSearchActive >= 2) throw new ApiError(409, fixedConcurrencyError);
    if (fixed) this.fixedSearchActive++;
    try { return await work(); }
    finally { if (fixed) this.fixedSearchActive--; }
  }

  private recordFailureHealth(providerId: string, error: ApiError): void {
    if (error.status === 402) {
      this.health.set(providerId, {
        status: "quota_exhausted",
        lastError: apiErrorText(error),
        checkedAt: this.now(),
      });
    } else if (error.status === 408 || error.status === 429 || error.status >= 500) {
      this.health.set(providerId, {
        status: "cooldown",
        lastError: apiErrorText(error),
        checkedAt: this.now(),
        cooldownUntil: this.now() + COOLDOWN_MS,
      });
    }
  }

  private recordSuccessHealth(providerId: string, latencyMs: number): void {
    this.health.set(providerId, {
      status: "healthy",
      latencyMs,
      checkedAt: this.now(),
    });
  }

  private async request<T>(route: ActiveRoute, request: ProviderRequest, parse: (value: unknown) => T, signal?: AbortSignal): Promise<T> {
    const t0 = this.now();
    try {
      const value = await route.transport.request(request, signal);
      signal?.throwIfAborted();
      const parsed = parse(value);
      this.lastError = null;
      this.recordSuccessHealth(route.adapter.id, Math.max(0, this.now() - t0));
      return parsed;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ApiError) {
        const diagnostic = safeApiError(error, route.apiKey);
        this.lastError = apiErrorText(diagnostic);
        this.recordFailureHealth(route.adapter.id, diagnostic);
        throw diagnostic;
      }
      throw error;
    }
  }

  async discover(domains: string[], signal?: AbortSignal): Promise<Capability[]> {
    this.currentRoute();
    if (!Array.isArray(domains) || domains.length < 1 || domains.length > 10 || domains.some(d => !/^[a-z][a-z0-9_-]{0,63}$/.test(d))) {
      throw new ApiError(400, "Supply 1–10 domain names, e.g. code, finance");
    }
    const route = this.routes.get("anysearch") ?? [...this.routes.values()].find(r => r.apiKey && adapterSupports(r.adapter, "discover"));
    if (!route?.apiKey) throw new ApiError(400, "AnySearch capability discovery is not configured");
    const names = [...new Set(domains)].sort();
    const key = JSON.stringify([route.identity, names]);
    const hit = this.metadata.get(key);
    if (hit) return structuredClone(hit);
    const req: ProviderRequest = route.adapter.discover
      ? route.adapter.discover.request(names, route.apiKey)
      : {
          path: `/v1/sub-domains?${new URLSearchParams(names.map(domain => ["domain", domain]))}`,
          method: "GET",
          headers: { Accept: "application/json", Authorization: `Bearer ${route.apiKey}` },
        };
    this.operations++;
    try {
      const result = await this.request(route, req, parseCapabilities, signal);
      this.metadata.set(key, result);
      return structuredClone(result);
    } finally { this.operations--; }
  }

  async search(query: string, count: number = searchCount.default, signal?: AbortSignal, options: SearchOptions = {}): Promise<SearchDetails> {
    signal?.throwIfAborted();
    this.currentRoute();
    if (typeof query !== "string" || !query.trim() || query.length > 128) throw new ApiError(400, "Supply a query of 1–128 characters");
    if (!isSearchCount(count)) throw new ApiError(400, "Search count must be an integer from 1 to 10");

    const available = this.availableProviders;
    const requested = options.provider;
    if (requested !== undefined && !this.knownSearchIds.has(requested) && !this.routes.has(requested)) {
      throw new ApiError(400, `Unknown search provider; use ${[...this.knownSearchIds].join(" or ")}`);
    }
    if (requested !== undefined) {
      const reqRoute = this.routes.get(requested);
      if (reqRoute && !adapterSupports(reqRoute.adapter, "web_search")) {
        throw new ApiError(400, `Unknown search provider; ${requested} does not support general web_search`);
      }
    }

    let selected: string;
    if (this.policy.mode === "auto") {
      if (requested && !available.includes(requested)) {
        throw new ApiError(400, `Requested provider is unavailable or outside the current scope. ${this.routingDescription()}`);
      }
      selected = requested ?? this.healthyProviders(available)[0] ?? available[0];
    } else {
      selected = this.route!.adapter.id;
      if (!available.includes(selected)) throw new ApiError(400, "No available search provider");
    }
    if (!selected) throw new ApiError(400, "No available search provider");

    if (options.tag !== undefined && !/^[a-z][a-z0-9_-]{0,63}\.[a-z0-9_.-]{1,128}$/.test(options.tag)) {
      throw new ApiError(400, "Invalid AnySearch capability tag");
    }
    if (options.zone !== undefined && options.zone !== "cn" && options.zone !== "intl") {
      throw new ApiError(400, "Invalid search zone");
    }
    if (options.language !== undefined && !/^[a-zA-Z][a-zA-Z0-9-]{0,34}$/.test(options.language)) {
      throw new ApiError(400, "Invalid search language");
    }
    if (options.params && (typeof options.params !== "object" || Array.isArray(options.params) || JSON.stringify(options.params).length > 16_000)) {
      throw new ApiError(400, "Invalid capability parameters");
    }

    const selectedRoute = this.routes.get(selected)!;
    const selectedDriver = selectedRoute.adapter.driver ?? selectedRoute.adapter.id;
    if ((options.tag || options.params || options.zone || options.language) && selectedDriver !== "anysearch") {
      throw new ApiError(400, `AnySearch-specific options conflict with the effective provider. Change the request or mode; specialized parameters will not be dropped. ${this.routingDescription()}`);
    }

    const requestOptions = { tag: options.tag, zone: options.zone, language: options.language, params: options.params };
    const key = JSON.stringify(["search", selectedRoute.identity, count, query, requestOptions]);
    if (this.policy.mode !== "fixed") {
      const active = AbortSignal.any([AbortSignal.timeout(90_000), ...(signal ? [signal] : [])]);
      return this.executeSearch(selected, query, count, active, requestOptions);
    }
    return this.coalesce(key, signal, active => this.executeSearch(selected, query, count, active, requestOptions));
  }

  private async executeSearch(provider: string, query: string, count: number, signal: AbortSignal, options: SearchOptions): Promise<SearchDetails> {
    return this.inFixedSlot(async () => {
      this.operations++;
      try {
        const available = this.availableProviders;
        const specialized = !!(options.tag || options.params || options.zone || options.language);
        const others = available.filter(id => id !== provider);
        const healthyOthers = this.healthyProviders(others);
        const cooledOthers = others.filter(id => !healthyOthers.includes(id));
        const candidates = this.policy.mode === "auto" && this.policy.recovery === "next" && !specialized
          ? [provider, ...healthyOthers, ...cooledOthers]
          : [provider];
        const errors: NonNullable<SearchDetails["errors"]> = [];
        for (let i = 0; i < candidates.length; i++) {
          const route = this.routes.get(candidates[i])!;
          const isAnySearch = (route.adapter.driver ?? route.adapter.id) === "anysearch";
          try {
            return await this.searchRoute(route, query, count, signal, isAnySearch ? options : {}, errors);
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof ApiError) || ![408, 429].includes(error.status) && error.status < 500 || i === candidates.length - 1) throw error;
            errors.push({ provider: candidates[i], status: error.status, error: apiErrorText(error) });
          }
        }
        throw new ApiError(502, "Search failed after provider recovery");
      } finally { this.operations--; }
    });
  }

  private async searchRoute(route: ActiveRoute, query: string, count: number, signal: AbortSignal, options: SearchOptions, previousErrors: NonNullable<SearchDetails["errors"]> = []): Promise<SearchDetails> {
    signal.throwIfAborted();
    if (!isSearchCount(count)) throw new ApiError(400, "Search count must be an integer from 1 to 10");
    if (!route.adapter.search) throw new ApiError(501, `${route.adapter.label} does not support general web_search`);
    const key = JSON.stringify([route.identity, count, query, options]);
    const cache = this.cache;
    const hit = cache.get(key);
    if (hit) {
      this.cacheHits++;
      return { ...hit, cached: true, ms: 0, costCny: 0, ...(previousErrors.length ? { errors: [...previousErrors] } : {}) };
    }
    const settle = this.reserve();
    try {
      const t0 = this.now();
      const adapter = route.adapter;
      const results = await this.request(route, adapter.search!.request(query, count, route.apiKey, options), adapter.search!.parse, signal);
      signal.throwIfAborted();
      const price = adapter.priceCny.search;
      const details: SearchDetails = {
        provider: adapter.id,
        providerLabel: adapter.label,
        providerDriver: adapter.driver ?? adapter.id,
        query,
        count,
        results,
        mirrors: mirrorOf(results),
        ms: this.now() - t0,
        cached: false,
        costCny: price === null ? null : results.length ? price : 0,
        ...(previousErrors.length ? { errors: [...previousErrors] } : {}),
      };
      if (results.length > 0) {
        settle(true);
        this.charge(route, "search");
        cache.set(key, details);
      }
      return details;
    } finally { settle(false); }
  }

  async fetchPage(url: string, signal?: AbortSignal, provider?: string): Promise<FetchResult & { costCny: number | null; provider?: string }> {
    signal?.throwIfAborted();
    this.currentRoute();
    if (provider !== undefined && !this.knownSearchIds.has(provider) && !this.routes.has(provider)) {
      throw new ApiError(400, "Unknown fetch provider");
    }

    let route: ActiveRoute | undefined;
    if (this.policy.mode === "auto" && provider) {
      route = this.routes.get(provider);
    } else if (this.policy.mode === "fixed" || provider) {
      route = this.route;
    } else {
      // Capability-aware auto resolution: if current route lacks web_fetch, check remaining available providers.
      route = this.route && adapterSupports(this.route.adapter, "web_fetch")
        ? this.route
        : this.availableProviders.map(id => this.routes.get(id)).find(r => r && adapterSupports(r.adapter, "web_fetch")) ?? this.route;
    }

    if (!route || !this.availableProviders.includes(route.adapter.id)) {
      throw new ApiError(400, "Fetch provider is unavailable or outside routing scope");
    }
    validateUrl(url);
    const fetchAdapter = route.adapter.fetch;
    if (!fetchAdapter) throw new ApiError(501, `${route.adapter.label} does not support page extraction`);
    const pageKey = route.identity + "\0" + url;
    const cache = this.pages;
    const hit = cache.get(pageKey);
    if (hit) { this.cacheHits++; return { ...hit, provider: route.adapter.id, costCny: 0 }; }
    return this.coalesce(`fetch:${pageKey}`, signal, active => this.fetchRoute(route!, fetchAdapter, pageKey, url, active));
  }

  private async fetchRoute(route: ActiveRoute, fetchAdapter: NonNullable<SearchAdapter["fetch"]>, pageKey: string,
    url: string, signal: AbortSignal): Promise<FetchResult & { costCny: number | null; provider?: string }> {
    signal.throwIfAborted();
    const cache = this.pages;
    const hit = cache.get(pageKey);
    if (hit) { this.cacheHits++; return { ...hit, provider: route.adapter.id, costCny: 0 }; }
    const settle = this.reserve();
    this.operations++;
    try {
      const parsed = await this.request(route, fetchAdapter.request(url, route.apiKey), fetchAdapter.parse, signal);
      const body: FetchResult = { ...parsed, normalized: true };
      signal?.throwIfAborted();
      const billable = body.content.trim().length > 0;
      if (billable) {
        settle(true);
        this.charge(route, "fetch");
        cache.set(pageKey, body);
      }
      const price = route.adapter.priceCny.fetch;
      return { ...body, provider: route.adapter.id, costCny: price === null ? null : billable ? price : 0 };
    } finally { settle(false); this.operations--; }
  }

  /** Proprietary X Search execution for enabled xAI instances. */
  async searchX(
    query: string,
    options: { provider?: string; allowedHandles?: string; dateWindow?: XDateWindow; imageUnderstanding?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<XSearchDetails> {
    signal?.throwIfAborted();
    if (this.switching) throw new ApiError(409, "Search configuration is being applied; retry after it completes");
    if (this.configurationError) throw this.configurationError;
    if (typeof query !== "string" || !query.trim() || query.length > 500) {
      throw new ApiError(400, "Supply an X Search query of 1–500 characters");
    }
    const targetId = options.provider ?? "xai";
    const route = this.routes.get(targetId) ?? [...this.routes.values()].find(r => r.apiKey && adapterSupports(r.adapter, "x_search"));
    if (!route?.apiKey || !route.adapter.xSearch) {
      throw new ApiError(400, "xAI (X Search) is not enabled or configured in web_search.json");
    }

    const defaults = this.xaiDefaults.get(route.adapter.id);
    const handles = normalizeHandles(options.allowedHandles ?? defaults?.allowedHandles ?? "");
    const dateWindow = options.dateWindow ?? defaults?.dateWindow ?? "7d";
    const imageUnderstanding = options.imageUnderstanding ?? defaults?.imageUnderstanding ?? true;
    const reqOpts: XSearchOptions = {
      model: defaults?.model ?? DEFAULT_XAI_MODEL,
      allowedHandles: handles,
      dateWindow,
      imageUnderstanding,
      now: this.now(),
    };

    const key = JSON.stringify(["x_search", route.identity, query.trim(), handles, dateWindow, imageUnderstanding]);
    const hit = this.xResults.get(key);
    if (hit) {
      this.cacheHits++;
      return { ...structuredClone(hit), cached: true, ms: 0, costCny: 0 };
    }

    return this.coalesce(key, signal, async active => {
      const settle = this.reserve();
      this.operations++;
      try {
        const t0 = this.now();
        const parsed = await this.request(
          route,
          route.adapter.xSearch!.request(query.trim(), route.apiKey, reqOpts),
          route.adapter.xSearch!.parse,
          active,
        );
        active.throwIfAborted();
        const details: XSearchDetails = {
          provider: route.adapter.id,
          query: query.trim(),
          summary: parsed.summary,
          citations: parsed.citations,
          ms: Math.max(0, this.now() - t0),
          cached: false,
          costCny: null,
        };
        if (parsed.summary.trim() || parsed.citations.length) {
          settle(true);
          this.charge(route, "search");
          this.xResults.set(key, details);
        }
        return structuredClone(details);
      } finally {
        settle(false);
        this.operations--;
      }
    });
  }

  /** User-triggered connection check for one configured provider instance. */
  async testConnection(providerId: string, signal?: AbortSignal): Promise<ConnectionTestResult> {
    if (this.switching) {
      return { ok: false, provider: providerId, message: "Configuration is saving; retry.", health: this.providerHealth(providerId) };
    }
    const route = this.routes.get(providerId);
    if (!route?.apiKey) {
      return { ok: false, provider: providerId, message: `${providerId} is disabled or unconfigured.`, health: this.providerHealth(providerId) };
    }
    const active = signal ? AbortSignal.any([AbortSignal.timeout(15_000), signal]) : AbortSignal.timeout(15_000);
    this.operations++;
    const t0 = this.now();
    try {
      let req: ProviderRequest;
      let parse: (value: unknown) => unknown;
      if (adapterSupports(route.adapter, "discover")) {
        req = route.adapter.discover
          ? route.adapter.discover.request(["code"], route.apiKey)
          : { path: "/v1/sub-domains?domain=code", method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${route.apiKey}` } };
        parse = parseCapabilities;
      } else if (route.adapter.xSearch) {
        const defaults = this.xaiDefaults.get(providerId);
        req = route.adapter.xSearch.request("pi", route.apiKey, { model: defaults?.model ?? DEFAULT_XAI_MODEL, dateWindow: "24h", imageUnderstanding: false, now: this.now() });
        parse = route.adapter.xSearch.parse;
      } else if (route.adapter.search) {
        req = route.adapter.search.request("pi", 1, route.apiKey);
        parse = route.adapter.search.parse;
      } else {
        return { ok: false, provider: providerId, message: "No probe endpoint available.", health: this.providerHealth(providerId) };
      }
      await this.request(route, req, parse, active);
      const latencyMs = Math.max(1, this.now() - t0);
      const health: ProviderHealth = { status: "healthy", latencyMs, checkedAt: this.now() };
      this.health.set(providerId, health);
      return { ok: true, provider: providerId, latencyMs, message: `${route.adapter.label}: connection OK (${latencyMs}ms).`, health };
    } catch (error) {
      active.throwIfAborted();
      const status = error instanceof ApiError ? error.status : undefined;
      const msg = error instanceof ApiError ? apiErrorText(error) : "Connection test failed.";
      return { ok: false, provider: providerId, status, message: `${route.adapter.label}: ${msg}`, health: this.providerHealth(providerId) };
    } finally {
      this.operations--;
    }
  }
}

/**
 * Page identity for mirror detection: `exec(3)`, `exec.3`, and `.../man3/exec.3`
 * all reduce to `exec#3`; ordinary pages match only by URL (excluding fragment).
 */
export function pageIdentity(r: { title: string; url: string }): string {
  const t = `${r.title} ${r.url}`;
  const m = t.match(/([a-z0-9_+-]{2,})\((\d[a-z]?)\)/i) ?? t.match(/\/?([a-z0-9_+-]{2,})\.(\d[a-z]?)(?:[.\s/#]|$)/i);
  if (m) return `${m[1].toLowerCase()}#${m[2]}`;
  const url = new URL(r.url);
  url.hash = "";
  return `url:${url.href}`;
}

/** mirrors[i] = 1-based first-seen index of the same identity, 0 when unique. */
export function mirrorOf(results: { title: string; url: string }[]): number[] {
  const first = new Map<string, number>();
  return results.map((r, i) => {
    const id = pageIdentity(r);
    const seen = first.get(id);
    if (seen !== undefined) return seen + 1;
    first.set(id, i);
    return 0;
  });
}

function resolveDailyLimit(env: Record<string, string | undefined> = process.env): number {
  const raw = env.PI_WEBSEARCH_DAILY_LIMIT;
  const parsed = raw !== undefined && raw !== "" ? Number.parseInt(raw, 10) : DEFAULT_DAILY_LIMIT;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_DAILY_LIMIT;
}
