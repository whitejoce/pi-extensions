import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { getAgentDir, readStoredCredential, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import {
  ConfigurationError,
  defaultSettings,
  isSearchCount,
  limitsFor,
  parseSettings,
  planFor,
  xDateWindows,
  type AnySearchLimits,
  type AuthReference,
  type ProviderMode,
  type ProviderSettings,
  type WebSearchSettings,
} from "./config-schema.js";
import { CredentialResolver, type PiCredentialReader } from "./credentials.js";
import { providerEndpoints } from "./endpoint.js";
import { fingerprint, parseLocalObject, readLocalFile, type LocalFile } from "./local-files.js";
import { createProviderAdapter, orderedDrivers } from "./registry.js";
import { adapterCapabilities, adapterSupports, type ProviderHealth, type SearchAdapter, type XDateWindow } from "./provider.js";
import type { ProviderChoice, ProviderInfo } from "./manager/state.js";
import { defaultPolicy, policyProviders, routingFor, type RoutingPolicy } from "./routing.js";

export interface ResolvedProvider {
  adapter: SearchAdapter;
  info: ProviderInfo & {
    driver: string;
    capabilitiesList: string[];
    capabilitiesSummary: string;
    dedicatedTool?: string;
    priceCny: number | null;
    health?: ProviderHealth;
    searchCount?: number;
    limits?: AnySearchLimits;
    model?: string;
    allowedHandles?: string;
    dateWindow?: XDateWindow;
    imageUnderstanding?: boolean;
  };
  apiKey?: string;
  baseUrl?: string;
  revision: string;
}

export interface LoadedConfiguration {
  source: "json" | "defaults" | "error";
  settings: WebSearchSettings;
  raw: Record<string, unknown>;
  mode: string;
  providers: ResolvedProvider[];
  revision: string;
  issue?: string;
}

export class ConfigurationConflict extends Error {}

export interface ProviderPagePatch {
  enabled?: boolean;
  baseUrl?: string;
  searchCount?: number;
  limits?: AnySearchLimits;
  allowedHandles?: string;
  dateWindow?: XDateWindow;
  imageUnderstanding?: boolean;
  model?: string;
}

export type PageSaveScope =
  | "overview"
  | "anysearch"
  | { deepseekSearchCount: number }
  | { providerId: string; patch: ProviderPagePatch };

export interface RepositoryOptions {
  agentDir?: string;
  readPiCredential?: PiCredentialReader;
  readFile?: (path: string) => LocalFile;
}

export function selectedProvider(config: LoadedConfiguration, mode = config.mode): ResolvedProvider {
  if (config.issue) throw new ConfigurationError(config.issue);
  const searchCapable = config.providers.filter(item => adapterSupports(item.adapter, "web_search"));
  const policy = routingFor(config.settings);
  const candidates = policyProviders(policy).map(id => searchCapable.find(item => item.info.id === id));
  const selected = mode === config.mode
    ? policy.mode === "fixed"
      ? candidates[0]
      : candidates.find(item => item?.info.enabled !== false && (policy.mode === "auto" ? item?.info.configuration === "configured" : item?.info.configuration !== "missing"))
    : mode === "auto"
      ? searchCapable.find(item => item.info.enabled !== false && item.info.configuration !== "missing")
      : searchCapable.find(item => item.info.id === mode);
  if (!selected) throw new ConfigurationError("No search API key: configure web_search.json and its referenced credential store");
  if (selected.info.enabled === false) throw new ConfigurationError(`${selected.adapter.label} is disabled in web_search.json`);
  if (selected.info.configuration !== "configured") throw new ConfigurationError(`${selected.adapter.label}: ${selected.info.issue ?? "credentials unavailable"}`);
  return selected;
}

/** Owns nonsecret settings; both credential stores are read-only. */
export class ConfigurationRepository {
  readonly configPath: string;
  readonly authPath: string;
  readonly piAuthPath: string;
  private readFile: (path: string) => LocalFile;
  private resolver: CredentialResolver;

  constructor(options: RepositoryOptions = {}) {
    const agent = options.agentDir ?? getAgentDir();
    this.configPath = join(agent, "web_search.json");
    this.authPath = join(agent, "web_search_auth.json");
    this.piAuthPath = join(agent, "auth.json");
    this.readFile = options.readFile ?? readLocalFile;
    const readPi = options.readPiCredential ?? (id => readStoredCredential(id, this.piAuthPath));
    this.resolver = new CredentialResolver(this.authPath, readPi, this.readFile);
    if (!options.readFile) this.ensureAuthStore();
  }

  /** Bootstrap an empty local credential store once; never replace an existing file. */
  private ensureAuthStore(): void {
    try {
      mkdirSync(dirname(this.authPath), { recursive: true, mode: 0o700 });
      writeFileSync(this.authPath, JSON.stringify({ version: 1, credentials: {
        anysearch: { type: "api_key", key: "YOUR_ANYSEARCH_API_KEY" },
      } }, null, 2) + "\n",
        { encoding: "utf8", flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return;
    }
  }

  private resolveInstance(
    adapter: SearchAdapter,
    config: ProviderSettings,
    extra: Partial<ResolvedProvider["info"]>,
    configIssue?: string,
  ): ResolvedProvider {
    const reference: AuthReference = config.auth;
    const caps = adapterCapabilities(adapter);
    const capabilityText = adapter.id === "anysearch"
      ? "Search · Extract"
      : adapter.xSearch && !adapter.search
        ? "X Search"
        : adapter.fetch
          ? "Search · Fetch"
          : "Search";
    const info: ResolvedProvider["info"] = {
      id: adapter.id as ResolvedProvider["info"]["id"],
      driver: adapter.driver ?? adapter.id,
      label: adapter.label,
      enabled: config.enabled,
      configuration: "missing",
      credentialSource: reference.source === "pi" ? "Pi auth" : "web-search auth",
      configurationFile: this.configPath,
      authFile: reference.source === "pi" ? this.piAuthPath : this.authPath,
      authReference: reference.source === "pi" ? reference.providerId : reference.credentialId,
      endpointLabel: "unavailable",
      capabilities: capabilityText,
      capabilitiesList: caps,
      capabilitiesSummary: adapter.capabilitiesSummary ?? caps.join(" · "),
      ...(adapter.dedicatedTool ? { dedicatedTool: adapter.dedicatedTool } : {}),
      priceCny: adapter.priceCny.search,
      ...extra,
    };
    if (configIssue) {
      info.configuration = "invalid";
      info.issue = configIssue;
      return { adapter, info, revision: "invalid" };
    }
    let baseUrl: string | undefined;
    try {
      const endpoints = providerEndpoints(adapter, config.baseUrl);
      Object.assign(info, endpoints);
      baseUrl = endpoints.baseUrl;
      info.endpointLabel = new URL(baseUrl).host;
    } catch (error) {
      info.configuration = "invalid";
      info.issue = (error as ConfigurationError).message;
      return { adapter, info, revision: "invalid" };
    }
    if (!config.enabled) {
      info.configuration = "missing";
      info.issue = "Provider disabled in web_search.json";
      return { adapter, info, baseUrl, revision: `disabled:${adapter.id}:${baseUrl}:${JSON.stringify(extra)}` };
    }
    const credential = this.resolver.resolve(reference);
    info.configuration = credential.state;
    info.issue = credential.issue;
    return {
      adapter,
      info,
      apiKey: credential.key,
      baseUrl,
      revision: fingerprint(`${adapter.id}\0${baseUrl}\0${credential.revision}\0${JSON.stringify(extra)}`),
    };
  }

  load(): LoadedConfiguration {
    const file = this.readFile(this.configPath);
    let raw: Record<string, unknown> = {};
    let settings = defaultSettings();
    let source: LoadedConfiguration["source"] = file.exists ? "json" : "defaults";
    let issue: string | undefined;
    if (file.exists) {
      try {
        raw = parseLocalObject(file, "web_search.json");
        settings = parseSettings(raw);
      } catch (error) {
        source = "error";
        issue = error instanceof ConfigurationError ? error.message : "Invalid web_search.json";
      }
    }

    const providers: ResolvedProvider[] = [];
    for (const adapter of orderedDrivers()) {
      if (adapter.id === "deepseek") {
        const cfg = settings.providers.deepseek;
        providers.push(this.resolveInstance(adapter, cfg, { searchCount: cfg.searchCount }, issue));
      } else if (adapter.id === "anysearch") {
        const cfg = settings.providers.anysearch;
        providers.push(this.resolveInstance(adapter, cfg, { limits: limitsFor(cfg.plan) }, issue));
      } else if (adapter.id === "xai") {
        const cfg = settings.providers.xai;
        providers.push(this.resolveInstance(adapter, cfg, {
          model: cfg.model,
          allowedHandles: cfg.allowedHandles,
          dateWindow: cfg.dateWindow,
          imageUnderstanding: cfg.imageUnderstanding,
        }, issue));
      }
    }

    if (settings.customProviders) {
      let priority = 40;
      for (const [id, cfg] of Object.entries(settings.customProviders)) {
        const adapter = createProviderAdapter(cfg.driver, id, cfg.label, priority++);
        providers.push(this.resolveInstance(adapter, cfg, {
          ...(cfg.searchCount !== undefined ? { searchCount: cfg.searchCount } : {}),
          ...(cfg.plan ? { limits: limitsFor(cfg.plan) } : {}),
          ...(cfg.model ? { model: cfg.model } : {}),
          ...(cfg.allowedHandles !== undefined ? { allowedHandles: cfg.allowedHandles } : {}),
          ...(cfg.dateWindow ? { dateWindow: cfg.dateWindow } : {}),
          ...(cfg.imageUnderstanding !== undefined ? { imageUnderstanding: cfg.imageUnderstanding } : {}),
        }, issue));
      }
    }

    return {
      source,
      raw,
      settings,
      mode: settings.routing.mode === "fixed" ? settings.routing.single : "auto",
      providers,
      issue,
      revision: fingerprint(JSON.stringify([file.revision, providers.map(item => item.revision)])),
    };
  }

  async save(
    expected: LoadedConfiguration,
    choice: ProviderChoice,
    limits: AnySearchLimits,
    routing?: RoutingPolicy,
    scope: PageSaveScope | "all" = "all",
  ): Promise<LoadedConfiguration> {
    if (expected.issue) throw new ConfigurationError(expected.issue);
    return withFileMutationQueue(this.configPath, async () => {
      const latest = this.load();
      if (latest.revision !== expected.revision) throw new ConfigurationConflict();
      // Preserve unknown, nonsecret fields while replacing only manager-owned values.
      const raw = structuredClone(latest.raw);
      raw.version = 1;
      if (scope === "overview" || scope === "all") {
        raw.routing = routing ?? (choice.kind === "override" && choice.mode !== "auto" ? { ...defaultPolicy(), mode: "fixed", single: choice.mode } : defaultPolicy());
      }
      if (scope === "anysearch" || scope === "all") {
        const plan = planFor(limits);
        if (JSON.stringify(latest.settings.providers.anysearch.plan) !== JSON.stringify(plan)) {
          const providers = (raw.providers ??= {}) as Record<string, unknown>;
          const anysearch = (providers.anysearch ??= {}) as Record<string, unknown>;
          anysearch.plan = plan;
        }
      }
      if (typeof scope === "object" && "deepseekSearchCount" in scope) {
        if (scope.deepseekSearchCount !== latest.settings.providers.deepseek.searchCount) {
          const providers = (raw.providers ??= {}) as Record<string, unknown>;
          const deepseek = (providers.deepseek ??= {}) as Record<string, unknown>;
          deepseek.searchCount = scope.deepseekSearchCount;
        }
      }
      let editedProviderId: string | undefined;
      if (typeof scope === "object" && "providerId" in scope) {
        editedProviderId = scope.providerId;
        const providers = (raw.providers ??= {}) as Record<string, unknown>;
        const target = (providers[scope.providerId] ??= {}) as Record<string, unknown>;
        const patch = scope.patch;
        if (patch.enabled !== undefined) target.enabled = patch.enabled;
        if (patch.baseUrl !== undefined) target.baseUrl = patch.baseUrl.trim();
        if (patch.searchCount !== undefined) {
          if (!isSearchCount(patch.searchCount)) throw new ConfigurationError("Expected searchCount from 1 to 10");
          target.searchCount = patch.searchCount;
        }
        if (patch.limits !== undefined) target.plan = planFor(patch.limits);
        if (patch.allowedHandles !== undefined) target.allowedHandles = patch.allowedHandles.trim();
        if (patch.dateWindow !== undefined) {
          if (!xDateWindows.includes(patch.dateWindow)) throw new ConfigurationError("Invalid xAI date window");
          target.dateWindow = patch.dateWindow;
        }
        if (patch.imageUnderstanding !== undefined) target.imageUnderstanding = patch.imageUnderstanding;
        if (patch.model !== undefined) target.model = patch.model.trim();
      }

      const parsed = parseSettings(raw);
      // Validate endpoint rules for edited baseUrl even when currently disabled.
      const resolvedAfter = editedProviderId ? latest.providers.find(p => p.info.id === editedProviderId) : undefined;
      if (typeof scope === "object" && "providerId" in scope && scope.patch.baseUrl !== undefined && resolvedAfter) {
        providerEndpoints(resolvedAfter.adapter, scope.patch.baseUrl.trim());
      }
      // Refuse disabling or breaking required web_search route.
      const checkSearchRoute =
        scope === "overview" ||
        scope === "all" ||
        scope === "anysearch" ||
        (typeof scope === "object" && "deepseekSearchCount" in scope) ||
        (resolvedAfter && adapterSupports(resolvedAfter.adapter, "web_search") &&
          parsed.routing.mode === "fixed" && parsed.routing.single === editedProviderId) ||
        (typeof scope === "object" && "providerId" in scope && scope.patch.enabled === false &&
          resolvedAfter && adapterSupports(resolvedAfter.adapter, "web_search"));
      if (checkSearchRoute) {
        const previewProviders = latest.providers.map(p => {
          const nextEnabled =
            p.info.id === "deepseek" ? parsed.providers.deepseek.enabled
              : p.info.id === "anysearch" ? parsed.providers.anysearch.enabled
                : p.info.id === "xai" ? parsed.providers.xai.enabled
                  : parsed.customProviders?.[p.info.id]?.enabled ?? p.info.enabled;
          return { ...p, info: { ...p.info, enabled: nextEnabled } };
        });
        selectedProvider({
          ...latest,
          providers: previewProviders,
          mode: parsed.routing.mode === "fixed" ? parsed.routing.single : "auto",
          settings: parsed,
        });
      }

      const text = JSON.stringify(raw, null, 2) + "\n";
      if (JSON.stringify(raw) === JSON.stringify(latest.raw) && latest.source === "json") return latest;
      mkdirSync(dirname(this.configPath), { recursive: true });
      const temporary = `${this.configPath}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
        if (this.load().revision !== expected.revision) throw new ConfigurationConflict();
        renameSync(temporary, this.configPath);
        const result = this.load();
        if (result.source !== "json" || JSON.stringify(result.raw) !== JSON.stringify(raw)) {
          throw new ConfigurationError("Settings readback failed; review disk configuration before retrying");
        }
        return result;
      } finally {
        try { unlinkSync(temporary); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") { /* no secret content; no rollback */ } }
      }
    });
  }
}
