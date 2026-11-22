import { randomUUID } from "node:crypto";
import { SearchClient } from "./client.js";
import { ConfigurationRepository, ConfigurationConflict, selectedProvider, type LoadedConfiguration } from "./config-store.js";
import { limitsFor, type AnySearchLimits, type ProviderId } from "./config-schema.js";
import type { ProviderApplyResult, ProviderChoice, ProviderManagerBackend, ProviderSnapshot } from "./manager/state.js";

/** Production management backend. Only safe snapshots cross into the screen. */
export class ProviderRuntime implements ProviderManagerBackend {
  private observed?: LoadedConfiguration;
  private token = "";
  constructor(readonly client: SearchClient, private repository: ConfigurationRepository,
    private onRouteChanged: () => void = () => {}, private isCurrent: () => boolean = () => true) {}
  private snapshot(config: LoadedConfiguration): ProviderSnapshot {
    const stats = this.client.stats();
    return {
      revision: this.token,
      saved: config.raw.routing === undefined ? { kind: "default" } : { kind: "override", mode: config.mode as ProviderChoice extends { kind: "override"; mode: infer M } ? M : never },
      defaultMode: "auto",
      active: { mode: this.client.providerMode === "invalid" ? null : this.client.providerMode as ProviderChoice extends { kind: "override"; mode: infer M } ? M : never,
        provider: ["deepseek", "anysearch"].includes(this.client.provider) ? this.client.provider as ProviderId : null },
      providers: config.providers.map(item => structuredClone(item.info)),
      pendingApply: !config.issue && !this.client.matchesConfiguration(config),
      anysearchLimits: limitsFor(config.settings.providers.anysearch.plan),
      dailyCalls: stats.dailyBilled, dailyLimit: stats.dailyLimit,
      knownCostCny: stats.knownCostCny, unknownCalls: stats.unknownCalls,
      configurationIssue: config.issue,
    };
  }
  async open(): Promise<ProviderSnapshot> {
    this.observed = this.repository.load();
    // A random handle hides content fingerprints and binds Apply to this inspection.
    this.token = randomUUID();
    return this.snapshot(this.observed);
  }
  async apply(choice: ProviderChoice, expectedRevision: string, limits: AnySearchLimits): Promise<ProviderApplyResult> {
    const baseline = this.observed ?? this.repository.load();
    const result = (outcome: ProviderApplyResult["outcome"], message: string, config = baseline): ProviderApplyResult =>
      ({ outcome, message, snapshot: this.snapshot(config) });
    if (!this.isCurrent()) return result("saveFailed", "This manager belongs to an ended session. Reopen it.");
    if (!this.observed || expectedRevision !== this.token || this.repository.load().revision !== baseline.revision) {
      // Keep the old handle on conflicts; a retry cannot accidentally authorize overwriting external edits.
      return result("conflict", "Configuration or credentials changed externally. Close and reopen before applying; draft retained.");
    }
    const mode = choice.kind === "default" ? "auto" : choice.mode;
    try { selectedProvider(baseline, mode); }
    catch { return result("saveFailed", "Target configuration is unavailable. Review the provider page."); }
    const release = this.client.acquireSwitch();
    if (!release) return result("busy", "A search/fetch request is still running. Retry after it settles; nothing was saved.");
    let saved: LoadedConfiguration | undefined;
    try {
      saved = await this.repository.save(baseline, choice, limits);
      this.observed = saved;
      this.token = randomUUID();
      if (!this.isCurrent()) return result("savedPendingApply", "Configuration saved; session ended before application. Reopen or reload Pi.", saved);
      // Credentials are never written; detect changes between persistence and publication too.
      const latest = this.repository.load();
      if (latest.revision !== saved.revision) return result("savedPendingApply", "Settings saved, but files changed before application. Refresh configuration before retrying.", saved);
      const changed = this.client.applyConfiguration(saved);
      if (changed) this.onRouteChanged();
      return result("applied", "Saved and applied to this session. Quota and fee totals retained.", saved);
    } catch (error) {
      if (error instanceof ConfigurationConflict) return result("conflict", "Configuration or credentials changed externally. Reopen before applying; nothing was overwritten.");
      if (saved) return result("savedPendingApply", "Configuration saved, but runtime application failed. Retry Apply or reload Pi.", saved);
      // A failed readback can follow a completed rename: expose that as a saved/pending state.
      const disk = this.repository.load();
      if (disk.source === "json" && disk.revision !== baseline.revision) {
        this.observed = disk; this.token = randomUUID();
        return result("savedPendingApply", "Disk configuration changed during save verification. Review saved settings, then refresh or reload Pi.", disk);
      }
      return result("saveFailed", "Configuration save failed. Draft retained; active route unchanged.");
    } finally { release(); }
  }
}
