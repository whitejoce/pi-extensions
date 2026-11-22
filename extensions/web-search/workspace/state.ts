/** Page-local configuration state; snapshots never contain API keys. */
import { anysearchPresets, isSearchCount, xDateWindows, type AnySearchLimits } from "../config-schema.js";
import { DEFAULT_XAI_MODEL } from "../providers/xai.js";
import type { PageSaveScope, ProviderPagePatch } from "../config-store.js";
import type { ProviderHealth, XDateWindow } from "../provider.js";
import { policyProviders, rotateRoutingOrder, samePolicy, type ProviderId, type RoutingPolicy, type SearchMode } from "./policy.js";
import type { ConnectionTestResult } from "../client.js";
export { anysearchPresets, xDateWindows };
export type { AnySearchLimits };
export type { ProviderId } from "./policy.js";

export interface ProviderInfo {
  id: ProviderId;
  driver?: string;
  label: string;
  configuration: "configured" | "missing" | "invalid";
  credentialSource: "Pi auth" | "web-search auth";
  endpointLabel: string;
  configurationFile: string;
  authFile: string;
  authReference: string;
  capabilities?: string;
  capabilitiesList?: string[];
  capabilitiesSummary?: string;
  dedicatedTool?: string;
  priceCny?: number | null;
  health?: ProviderHealth;
  supportsSearch?: boolean;
  supportsXSearch?: boolean;
  baseUrl?: string;
  searchUrl?: string;
  fetchUrl?: string;
  xSearchUrl?: string;
  enabled?: boolean;
  issue?: string;
  searchCount?: number;
  limits?: AnySearchLimits;
  model?: string;
  allowedHandles?: string;
  dateWindow?: XDateWindow;
  imageUnderstanding?: boolean;
}

export interface ProviderSnapshot {
  revision: string;
  savedPolicy: RoutingPolicy;
  activePolicy: RoutingPolicy;
  pendingApply: boolean;
  providers: ProviderInfo[];
  anysearchLimits: AnySearchLimits;
  deepseekSearchCount: number;
  dailyCalls: number;
  dailyLimit: number;
  knownCostCny: number;
  unknownCalls: number;
  cacheHits?: number;
  pendingCalls?: number;
  lastError?: string;
}

export type ApplyOutcome = "applied" | "busy" | "conflict" | "saveFailed" | "savedPendingApply";
export interface ProviderApplyResult { outcome: ApplyOutcome; snapshot: ProviderSnapshot; message: string }

export interface ProviderManagerBackend {
  usage?(): Partial<ProviderSnapshot>;
  open(): Promise<ProviderSnapshot>;
  apply(policy: RoutingPolicy, revision: string, limits: AnySearchLimits, scope: PageSaveScope): Promise<ProviderApplyResult>;
  testProvider?(providerId: string): Promise<ConnectionTestResult>;
}

export interface ProviderDraft {
  id: string;
  driver: string;
  enabled: boolean;
  baseUrl: string;
  searchCount?: number;
  limits?: AnySearchLimits;
  model?: string;
  allowedHandles?: string;
  dateWindow?: XDateWindow;
  imageUnderstanding?: boolean;
}

export function parseRequestLimit(text: string): number | undefined {
  if (!/^[1-9]\d*$/.test(text)) return;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
}

const equalLimits = (a: AnySearchLimits, b: AnySearchLimits) =>
  a.tier === b.tier && a.dailyRequests === b.dailyRequests && a.qps === b.qps;

export function resolvePolicy(snapshot: ProviderSnapshot, policy: RoutingPolicy): { ready: boolean; reason: string } {
  const selected = policyProviders(policy).map(id => snapshot.providers.find(provider => provider.id === id));
  const ready = selected.filter(provider => provider?.configuration === "configured" && provider.enabled !== false);
  if (policy.mode !== "fixed") {
    return { ready: ready.length > 0, reason: ready.length ? "" : "Configure at least one provider before applying." };
  }
  if (selected.some(provider => provider?.configuration === "invalid")) {
    return { ready: false, reason: "Fix the selected provider's invalid configuration." };
  }
  if (ready.length === selected.length) return { ready: true, reason: "" };
  return { ready: false, reason: "Configure the selected provider's API key." };
}

function buildProviderDraft(info: ProviderInfo, fallbackLimits: AnySearchLimits, fallbackCount: number): ProviderDraft {
  const driver = info.driver ?? info.id;
  return {
    id: info.id,
    driver,
    enabled: info.enabled !== false,
    baseUrl: info.baseUrl ?? (driver === "deepseek" ? "https://api.deepseek.com" : driver === "anysearch" ? "https://api.anysearch.com" : driver === "xai" ? "https://api.x.ai" : ""),
    ...(driver === "deepseek" ? { searchCount: info.searchCount ?? fallbackCount } : {}),
    ...(driver === "anysearch" ? { limits: structuredClone(info.limits ?? fallbackLimits) } : {}),
    ...(driver === "xai" ? {
      model: info.model ?? DEFAULT_XAI_MODEL,
      allowedHandles: info.allowedHandles ?? "",
      dateWindow: info.dateWindow ?? "7d",
      imageUnderstanding: info.imageUnderstanding ?? true,
    } : {}),
  };
}

export type ProviderFieldKey =
  | "enabled"
  | "baseUrl"
  | "searchCount"
  | "tier"
  | "dailyRequests"
  | "qps"
  | "allowedHandles"
  | "dateWindow"
  | "imageUnderstanding"
  | "test";

export class ProviderManagerState {
  snapshot: ProviderSnapshot;
  draft: RoutingPolicy;
  draftLimits: AnySearchLimits;
  draftSearchCount: number;
  draftProviders: Record<string, ProviderDraft> = {};
  savedProviders: Record<string, ProviderDraft> = {};
  private customLimits: Record<string, AnySearchLimits> = {};
  private disposed = false;
  applying = false;
  testing = false;
  notice = "";
  noticeTone: "muted" | "warning" | "error" | "success" = "muted";

  constructor(snapshot: ProviderSnapshot, private backend: ProviderManagerBackend) {
    this.snapshot = structuredClone(snapshot);
    this.draft = structuredClone(snapshot.savedPolicy);
    this.draftLimits = structuredClone(snapshot.anysearchLimits);
    this.draftSearchCount = snapshot.deepseekSearchCount;
    this.rebuildProviderDrafts(snapshot);
    if (snapshot.pendingApply) {
      this.notice = "Saved but not active · Apply to retry.";
      this.noticeTone = "warning";
    }
  }

  private rebuildProviderDrafts(snapshot: ProviderSnapshot): void {
    this.savedProviders = {};
    this.draftProviders = {};
    this.customLimits = { anysearch: { ...snapshot.anysearchLimits, tier: "custom" } };
    for (const info of snapshot.providers) {
      const draft = buildProviderDraft(info, snapshot.anysearchLimits, snapshot.deepseekSearchCount);
      this.savedProviders[info.id] = structuredClone(draft);
      this.draftProviders[info.id] = structuredClone(draft);
      if (draft.limits) this.customLimits[info.id] = { ...draft.limits, tier: "custom" };
    }
  }

  get providerIds(): string[] {
    return this.snapshot.providers.map(p => p.id);
  }

  providerFields(providerId: string): ProviderFieldKey[] {
    const draft = this.draftProviders[providerId];
    if (!draft) return [];
    const driver = draft.driver;
    if (driver === "deepseek") return ["enabled", "baseUrl", "searchCount", "test"];
    if (driver === "anysearch") {
      const custom = draft.limits?.tier === "custom";
      return ["enabled", "baseUrl", "tier", ...(custom ? ["dailyRequests" as const, "qps" as const] : []), "test"];
    }
    if (driver === "xai") return ["enabled", "baseUrl", "allowedHandles", "dateWindow", "imageUnderstanding", "test"];
    return ["enabled", "baseUrl", "test"];
  }

  providerDirty(providerId: string): boolean {
    const saved = this.savedProviders[providerId];
    const draft = this.draftProviders[providerId];
    if (!saved || !draft) return false;
    if (providerId === "anysearch" && draft.limits && !equalLimits(draft.limits, this.snapshot.anysearchLimits)) return true;
    if (providerId === "deepseek" && draft.searchCount !== this.snapshot.deepseekSearchCount) return true;
    return JSON.stringify(saved) !== JSON.stringify(draft);
  }

  get modeDirty(): boolean { return !samePolicy(this.draft, this.snapshot.savedPolicy); }
  updateUsage(): void { Object.assign(this.snapshot, this.backend.usage?.() ?? {}); }
  get limitsDirty(): boolean {
    const anyDraft = this.draftProviders.anysearch?.limits ?? this.draftLimits;
    return !equalLimits(anyDraft, this.snapshot.anysearchLimits);
  }
  get countDirty(): boolean {
    const dsCount = this.draftProviders.deepseek?.searchCount ?? this.draftSearchCount;
    return dsCount !== this.snapshot.deepseekSearchCount;
  }
  get dirty(): boolean {
    return this.modeDirty || this.limitsDirty || this.countDirty ||
      Object.keys(this.draftProviders).some(id => this.providerDirty(id));
  }
  get target() { return resolvePolicy(this.snapshot, this.draft); }
  get canApply(): boolean { return this.dirty || this.snapshot.pendingApply; }
  get editablePlanFields(): number { return this.draftLimits.tier === "custom" ? 3 : 1; }
  get availableProviders(): ProviderInfo[] {
    return this.snapshot.providers.filter(
      provider => provider.supportsSearch !== false && provider.configuration === "configured" && provider.enabled !== false,
    );
  }

  routingProviders(mode: SearchMode): ProviderId[] {
    const available = this.availableProviders.map(provider => provider.id);
    if (mode === "auto") {
      const ordered = this.draft.order.filter(id => available.includes(id));
      for (const id of available) if (!ordered.includes(id)) ordered.push(id);
      return ordered;
    }
    if (mode === "fixed") return available.includes(this.draft.single) ? [this.draft.single] : [];
    return [];
  }

  choose(mode: SearchMode): void {
    if (this.disposed || this.applying) return;
    if (mode === "fixed" && !this.availableProviders.some(provider => provider.id === this.draft.single) && this.availableProviders.length) {
      this.draft.single = this.availableProviders[0]!.id;
    }
    this.draft.mode = mode;
    this.notice = "";
  }

  rotateOrder(direction: -1 | 1 = 1): void {
    if (this.disposed || this.applying || this.draft.order.length < 2) return;
    this.draft.order = rotateRoutingOrder(this.draft.order, direction);
    this.notice = `Priority order: ${this.draft.order.join(" → ")}`;
    this.noticeTone = "muted";
  }

  cycleRecovery(): void {
    if (this.disposed || this.applying || this.draft.mode === "fixed") return;
    this.draft.recovery = this.draft.recovery === "stop" ? "next" : "stop";
    this.notice = "";
  }

  cycleRoutingOption(mode: SearchMode = this.draft.mode, direction: -1 | 1 = 1): void {
    if (this.disposed || this.applying) return;
    if (mode === "auto") {
      this.rotateOrder(direction);
      return;
    }
    if (mode === "fixed") {
      const available = this.availableProviders;
      if (!available.length) return;
      const index = available.findIndex(provider => provider.id === this.draft.single);
      this.draft.single = available[index < 0 ? direction === 1 ? 0 : available.length - 1 : (index + direction + available.length) % available.length]!.id;
    }
    this.notice = "";
  }

  discard(): void {
    if (this.applying) return;
    this.draft = structuredClone(this.snapshot.savedPolicy);
    this.draftLimits = structuredClone(this.snapshot.anysearchLimits);
    this.draftSearchCount = this.snapshot.deepseekSearchCount;
    this.rebuildProviderDrafts(this.snapshot);
    this.notice = "";
  }

  reset(): void {
    if (this.disposed || this.applying) return;
    this.discard();
    this.notice = "Draft reset.";
    this.noticeTone = "muted";
  }

  toggleProviderEnabled(providerId: string): void {
    const draft = this.draftProviders[providerId];
    if (!draft || this.disposed || this.applying) return;
    draft.enabled = !draft.enabled;
    this.notice = "";
  }

  setProviderBaseUrl(providerId: string, baseUrl: string): boolean {
    const draft = this.draftProviders[providerId];
    if (!draft || this.disposed || this.applying) return false;
    const trimmed = baseUrl.trim();
    if (!trimmed) {
      this.notice = "Enter a valid http(s) base URL.";
      this.noticeTone = "error";
      return false;
    }
    draft.baseUrl = trimmed;
    this.notice = "";
    return true;
  }

  setXaiHandles(providerId: string, handles: string): void {
    const draft = this.draftProviders[providerId];
    if (!draft || this.disposed || this.applying) return;
    draft.allowedHandles = handles.trim();
    this.notice = "";
  }

  cycleXaiWindow(providerId: string, direction: -1 | 1 = 1): void {
    const draft = this.draftProviders[providerId];
    if (!draft || this.disposed || this.applying) return;
    const idx = xDateWindows.indexOf(draft.dateWindow ?? "7d");
    draft.dateWindow = xDateWindows[(Math.max(0, idx) + direction + xDateWindows.length) % xDateWindows.length];
    this.notice = "";
  }

  toggleXaiImage(providerId: string): void {
    const draft = this.draftProviders[providerId];
    if (!draft || this.disposed || this.applying) return;
    draft.imageUnderstanding = !(draft.imageUnderstanding ?? true);
    this.notice = "";
  }

  cycleTier(direction: -1 | 1 = 1, providerId = "anysearch"): void {
    if (this.disposed || this.applying) return;
    const draft = this.draftProviders[providerId];
    const currentLimits = draft?.limits ?? this.draftLimits;
    const custom = this.customLimits[providerId] ?? { ...currentLimits, tier: "custom" as const };
    const tiers = [anysearchPresets.free, anysearchPresets.developer, custom];
    const current = tiers.findIndex(limits => limits.tier === currentLimits.tier);
    const next = { ...tiers[(Math.max(0, current) + direction + tiers.length) % tiers.length]! };
    if (draft) draft.limits = structuredClone(next);
    if (providerId === "anysearch") this.draftLimits = structuredClone(next);
    this.notice = "";
  }

  setCustomLimit(field: "dailyRequests" | "qps", text: string, providerId = "anysearch"): boolean {
    if (this.disposed || this.applying) return false;
    const draft = this.draftProviders[providerId];
    const targetLimits = draft?.limits ?? this.draftLimits;
    if (targetLimits.tier !== "custom") {
      this.notice = "Select Custom to edit plan declarations.";
      this.noticeTone = "muted";
      return false;
    }
    const value = parseRequestLimit(text);
    if (value === undefined) {
      this.notice = "Enter a positive whole number.";
      this.noticeTone = "error";
      return false;
    }
    if (targetLimits[field] !== value) {
      const updated = { ...targetLimits, tier: "custom" as const, [field]: value };
      if (draft) draft.limits = updated;
      if (providerId === "anysearch") this.draftLimits = structuredClone(updated);
      this.customLimits[providerId] = { ...updated };
    }
    this.notice = "";
    return true;
  }

  setDeepSeekSearchCount(value: number | undefined, providerId = "deepseek"): boolean {
    if (this.disposed || this.applying) return false;
    if (!isSearchCount(value)) {
      this.notice = "Enter a whole number from 1 to 10.";
      this.noticeTone = "error";
      return false;
    }
    if (providerId === "deepseek") this.draftSearchCount = value;
    const draft = this.draftProviders[providerId];
    if (draft) draft.searchCount = value;
    this.notice = "";
    return true;
  }

  async testConnection(providerId: string): Promise<void> {
    if (this.disposed || this.applying || this.testing) return;
    if (this.providerDirty(providerId)) {
      this.notice = "Save changes (Ctrl+S) before testing live connection.";
      this.noticeTone = "warning";
      return;
    }
    if (!this.backend.testProvider) return;
    this.testing = true;
    this.notice = `Testing ${providerId} connection…`;
    this.noticeTone = "muted";
    try {
      const res = await this.backend.testProvider(providerId);
      if (this.disposed) return;
      const target = this.snapshot.providers.find(p => p.id === providerId);
      if (target) target.health = res.health;
      this.notice = res.message;
      this.noticeTone = res.ok ? "success" : "warning";
    } catch {
      if (!this.disposed) {
        this.notice = `Connection test failed for ${providerId}.`;
        this.noticeTone = "error";
      }
    } finally {
      this.testing = false;
    }
  }

  dispose(): void { this.disposed = true; }

  async refresh(): Promise<void> {
    if (this.disposed || this.applying) return;
    if (this.dirty) {
      this.notice = "Draft retained · Apply or reset before refreshing.";
      this.noticeTone = "warning";
      return;
    }
    this.applying = true;
    try {
      const snapshot = await this.backend.open();
      if (this.disposed) return;
      this.snapshot = structuredClone(snapshot);
      this.draft = structuredClone(snapshot.savedPolicy);
      this.draftLimits = structuredClone(snapshot.anysearchLimits);
      this.draftSearchCount = snapshot.deepseekSearchCount;
      this.rebuildProviderDrafts(snapshot);
      this.notice = snapshot.pendingApply ? "Saved but not active · Apply to retry." : "Configuration refreshed.";
      this.noticeTone = snapshot.pendingApply ? "warning" : "muted";
    } catch {
      this.notice = "Refresh failed.";
      this.noticeTone = "error";
    } finally {
      this.applying = false;
    }
  }

  async apply(scope: string = "overview"): Promise<ApplyOutcome | undefined> {
    const pageDirty = scope === "overview" ? this.modeDirty : this.providerDirty(scope);
    if (this.disposed || this.applying || (!pageDirty && !this.snapshot.pendingApply)) return;
    if (scope === "overview" && !this.target.ready) {
      this.notice = this.target.reason;
      this.noticeTone = "error";
      return;
    }
    this.applying = true;
    this.notice = "Applying…";
    this.noticeTone = "muted";

    const policy = structuredClone(scope === "overview" ? this.draft : this.snapshot.savedPolicy);
    const anyDraftLimits = this.draftProviders.anysearch?.limits;
    const effectiveAnyLimits = anyDraftLimits && !equalLimits(anyDraftLimits, this.snapshot.anysearchLimits)
      ? anyDraftLimits
      : this.draftLimits;
    const limits = structuredClone(scope === "anysearch" ? effectiveAnyLimits : this.snapshot.anysearchLimits);

    let saveScope: PageSaveScope;
    if (scope === "overview") {
      saveScope = "overview";
    } else if (scope === "anysearch") {
      const saved = this.savedProviders.anysearch;
      const draft = this.draftProviders.anysearch;
      const onlyLimitsChanged = !saved || !draft || (saved.enabled === draft.enabled && saved.baseUrl === draft.baseUrl);
      saveScope = onlyLimitsChanged
        ? "anysearch"
        : { providerId: "anysearch", patch: { enabled: draft.enabled, baseUrl: draft.baseUrl, limits } };
    } else if (scope === "deepseek") {
      const saved = this.savedProviders.deepseek;
      const draft = this.draftProviders.deepseek;
      const nextCount = draft?.searchCount !== undefined && draft.searchCount !== this.snapshot.deepseekSearchCount
        ? draft.searchCount
        : this.draftSearchCount;
      const onlyCountChanged = !saved || !draft || (saved.enabled === draft.enabled && saved.baseUrl === draft.baseUrl);
      saveScope = onlyCountChanged
        ? { deepseekSearchCount: nextCount }
        : { providerId: "deepseek", patch: { enabled: draft.enabled, baseUrl: draft.baseUrl, searchCount: nextCount } };
    } else {
      const draft = this.draftProviders[scope];
      const patch: ProviderPagePatch = {
        enabled: draft?.enabled,
        baseUrl: draft?.baseUrl,
        ...(draft?.searchCount !== undefined ? { searchCount: draft.searchCount } : {}),
        ...(draft?.limits !== undefined ? { limits: draft.limits } : {}),
        ...(draft?.model !== undefined ? { model: draft.model } : {}),
        ...(draft?.allowedHandles !== undefined ? { allowedHandles: draft.allowedHandles } : {}),
        ...(draft?.dateWindow !== undefined ? { dateWindow: draft.dateWindow } : {}),
        ...(draft?.imageUnderstanding !== undefined ? { imageUnderstanding: draft.imageUnderstanding } : {}),
      };
      saveScope = { providerId: scope, patch };
    }

    try {
      const result = await this.backend.apply(policy, this.snapshot.revision, limits, saveScope);
      if (this.disposed) return;
      this.snapshot = structuredClone(result.snapshot);
      if (result.outcome === "applied") {
        this.draft = structuredClone(result.snapshot.savedPolicy);
        this.draftLimits = structuredClone(result.snapshot.anysearchLimits);
        this.draftSearchCount = result.snapshot.deepseekSearchCount;
        this.rebuildProviderDrafts(result.snapshot);
      }
      this.notice = result.message;
      this.noticeTone = result.outcome === "applied"
        ? "success"
        : result.outcome === "busy" || result.outcome === "savedPendingApply"
          ? "warning"
          : "error";
      return result.outcome;
    } catch {
      if (!this.disposed) {
        this.notice = "Apply failed · draft retained.";
        this.noticeTone = "error";
      }
    } finally {
      this.applying = false;
    }
  }
}
