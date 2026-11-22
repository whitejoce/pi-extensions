import { randomUUID } from "node:crypto";
import {
  ConfigurationConflict,
  type ConfigurationRepository,
  type LoadedConfiguration,
  type PageSaveScope,
  type ProviderPagePatch,
} from "../config-store.js";
import { ConfigurationError, limitsFor } from "../config-schema.js";
import { adapterSupports, type ProviderHealth, type XDateWindow } from "../provider.js";
import { routingFor, samePolicy } from "../routing.js";
import type { ConnectionTestResult, SearchClient } from "../client.js";
import type {
  AnySearchLimits,
  ProviderApplyResult,
  ProviderInfo,
  ProviderManagerBackend,
  ProviderSnapshot,
} from "./state.js";

export class WorkspaceBackend implements ProviderManagerBackend {
  usage(): Partial<ProviderSnapshot> {
    const s = this.client.stats();
    return {
      dailyCalls: s.dailyBilled,
      dailyLimit: s.dailyLimit,
      pendingCalls: s.dailyPending,
      cacheHits: s.cacheHits,
      knownCostCny: s.knownCostCny,
      unknownCalls: s.unknownCalls,
      lastError: s.lastError ?? undefined,
    };
  }

  private observed?: LoadedConfiguration;
  private token = "";

  constructor(
    private client: SearchClient,
    private repository: ConfigurationRepository,
    private current: () => boolean,
  ) {}

  private mapProvider(p: LoadedConfiguration["providers"][number], healthMap?: Map<string, ProviderHealth>): ProviderInfo {
    const health = healthMap?.get(p.info.id) ?? this.client.providerHealth(p.info.id);
    return {
      ...p.info,
      credentialSource: p.info.credentialSource === "Pi auth" ? "Pi auth" : "web-search auth",
      configurationFile: p.info.configurationFile ?? this.repository.configPath,
      authFile: p.info.authFile ?? "",
      authReference: p.info.authReference ?? "",
      health,
      supportsSearch: adapterSupports(p.adapter, "web_search"),
      supportsXSearch: adapterSupports(p.adapter, "x_search"),
    };
  }

  private snapshot(config: LoadedConfiguration): ProviderSnapshot {
    const stats = this.client.stats();
    return {
      revision: this.token,
      savedPolicy: routingFor(config.settings),
      activePolicy: this.client.routingPolicy,
      pendingApply: !config.issue && !this.client.matchesConfiguration(config),
      providers: config.providers.map(p => this.mapProvider(p)),
      anysearchLimits: limitsFor(config.settings.providers.anysearch.plan),
      deepseekSearchCount: config.settings.providers.deepseek.searchCount,
      dailyCalls: stats.dailyBilled,
      dailyLimit: stats.dailyLimit,
      knownCostCny: stats.knownCostCny,
      unknownCalls: stats.unknownCalls,
      cacheHits: stats.cacheHits,
      pendingCalls: stats.dailyPending,
      lastError: config.issue ?? stats.lastError ?? undefined,
    };
  }

  async open(): Promise<ProviderSnapshot> {
    this.observed = this.repository.load();
    this.token = randomUUID();
    return this.snapshot(this.observed);
  }

  async testProvider(providerId: string): Promise<ConnectionTestResult> {
    return this.client.testConnection(providerId);
  }

  async apply(
    policy: Parameters<ProviderManagerBackend["apply"]>[0],
    revision: string,
    limits: AnySearchLimits,
    scope: PageSaveScope,
  ): Promise<ProviderApplyResult> {
    const baseline = this.observed ?? this.repository.load();
    const result = (outcome: ProviderApplyResult["outcome"], message: string, config = baseline) => ({
      outcome,
      message,
      snapshot: this.snapshot(config),
    });

    if (!this.current()) return result("saveFailed", "Session ended. Reopen /websearch.");
    if (!this.observed || revision !== this.token || this.repository.load().revision !== baseline.revision) {
      return result("conflict", "Configuration changed externally. Refresh before saving.");
    }
    const editingOverview = scope === "overview";
    const editingSearchScopedProvider =
      scope === "anysearch" ||
      (typeof scope === "object" && "deepseekSearchCount" in scope) ||
      (typeof scope === "object" && "providerId" in scope &&
        baseline.providers.some(p => p.info.id === scope.providerId && adapterSupports(p.adapter, "web_search")));
    if (!editingOverview && editingSearchScopedProvider && !samePolicy(routingFor(baseline.settings), this.client.routingPolicy)) {
      return result("saveFailed", "Apply saved routing in Overview before saving provider settings.");
    }

    const release = this.client.acquireSwitch();
    if (!release) return result("busy", "A request is running. Wait or cancel it before saving.");

    let saved: LoadedConfiguration | undefined;
    try {
      const beforeXaiEnabled = baseline.providers.find(p => p.info.dedicatedTool)?.info.enabled ?? false;
      saved = await this.repository.save(baseline, { kind: "default" }, limits, policy, scope);
      this.observed = saved;
      this.token = randomUUID();
      if (!this.current() || this.repository.load().revision !== saved.revision) {
        return result("savedPendingApply", "Saved, but runtime application needs retry or reload.", saved);
      }
      this.client.applyConfiguration(saved);
      const afterXaiEnabled = saved.providers.find(p => p.info.dedicatedTool)?.info.enabled ?? false;
      const reloadHint = !beforeXaiEnabled && afterXaiEnabled
        ? " Saved and applied. Run /reload to register newly enabled dedicated tools."
        : "Saved and applied. Usage totals retained.";
      return result("applied", reloadHint.trim(), saved);
    } catch (error) {
      if (error instanceof ConfigurationConflict) return result("conflict", "Files changed externally; nothing overwritten.");
      if (error instanceof ConfigurationError) return result("saveFailed", error.message);
      const disk = this.repository.load();
      if (saved || disk.revision !== baseline.revision) {
        this.observed = disk;
        this.token = randomUUID();
        return result("savedPendingApply", "Review saved configuration; application or readback failed.", disk);
      }
      return result("saveFailed", "Save failed. Active configuration unchanged.");
    } finally {
      release();
    }
  }
}

export type { ProviderPagePatch, XDateWindow };
