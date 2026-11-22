/** Safe management contract and drafts. No configuration, filesystem or HTTP imports. */
import { providerModes, anysearchPresets, type ProviderMode, type ProviderId, type AnySearchLimits } from "../config-schema.js";
export { providerModes, anysearchPresets };
export type { ProviderMode, ProviderId, AnySearchLimits, AnySearchTier } from "../config-schema.js";
export type ProviderChoice = { kind: "default" } | { kind: "override"; mode: ProviderMode };
const equalLimits = (a: AnySearchLimits, b: AnySearchLimits): boolean => a.tier === b.tier && a.dailyRequests === b.dailyRequests && a.qps === b.qps;
export function parseRequestLimit(text: string): number | undefined {
  if (!/^[1-9]\d*$/.test(text)) return;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : undefined;
}
export interface ProviderInfo {
  id: ProviderId;
  label: string;
  configuration: "configured" | "missing" | "invalid";
  credentialSource: "Pi auth" | "web-search auth" | "none";
  endpointLabel: string;
  capabilities: string;
  priceCny: number | null;
  issue?: string;
  enabled?: boolean;
  configurationFile?: string;
  authFile?: string;
  authReference?: string;
  baseUrl?: string;
  searchUrl?: string;
  fetchUrl?: string;
}
export interface ProviderSnapshot {
  revision: string;
  saved: ProviderChoice;
  defaultMode: ProviderMode | null;
  active: { mode: ProviderMode | null; provider: ProviderId | null };
  providers: ProviderInfo[];
  pendingApply: boolean;
  anysearchLimits: AnySearchLimits;
  dailyCalls: number;
  dailyLimit: number;
  knownCostCny: number;
  unknownCalls: number;
  configurationIssue?: string;
}
export type ApplyOutcome = "applied" | "busy" | "conflict" | "saveFailed" | "savedPendingApply";
export interface ProviderApplyResult { outcome: ApplyOutcome; snapshot: ProviderSnapshot; message: string }
export interface ProviderManagerBackend {
  open(): Promise<ProviderSnapshot>;
  apply(choice: ProviderChoice, expectedRevision: string, limits: AnySearchLimits): Promise<ProviderApplyResult>;
}
export interface ResolvedChoice { mode: ProviderMode | null; provider?: ProviderInfo; ready: boolean; reason: string }
export const modeLabel = (mode: ProviderMode | null): string => mode === "auto" ? "Auto" : mode === "deepseek" ? "DeepSeek" : mode === "anysearch" ? "AnySearch" : "Unavailable";
const equalChoice = (a: ProviderChoice, b: ProviderChoice): boolean => a.kind === b.kind && (a.kind === "default" || b.kind === "override" && a.mode === b.mode);

export function resolveChoice(snapshot: ProviderSnapshot, choice: ProviderChoice): ResolvedChoice {
  const mode = choice.kind === "default" ? snapshot.defaultMode : choice.mode;
  if (snapshot.configurationIssue) return { mode, ready: false, reason: snapshot.configurationIssue };
  if (!mode) return { mode, ready: false, reason: "Invalid provider mode in file configuration" };
  // Auto selects configured credentials in fixed order; an invalid preferred endpoint is an error, not failover.
  const provider = mode === "auto"
    ? ["deepseek", "anysearch"].map(id => snapshot.providers.find(item => item.id === id)).find(item => item && item.enabled !== false && item.configuration !== "missing")
    : snapshot.providers.find(item => item.id === mode);
  if (!provider) return { mode, ready: false, reason: "No provider credentials configured" };
  if (provider.enabled === false) return { mode, provider, ready: false, reason: "Provider is disabled in web_search.json" };
  return { mode, provider, ready: provider.configuration === "configured",
    reason: provider.issue ?? (provider.configuration === "configured" ? mode === "auto" ? "DeepSeek first, then AnySearch" : "Explicit provider selection" : "Missing credentials") };
}

export class ProviderManagerState {
  snapshot: ProviderSnapshot;
  draft: ProviderChoice;
  draftLimits: AnySearchLimits;
  private customLimits: AnySearchLimits;
  applying = false;
  notice = "Select a mode, then Apply. Addresses and credentials stay in files.";
  noticeTone: "muted" | "warning" | "error" | "success" = "muted";
  private disposed = false;
  constructor(snapshot: ProviderSnapshot, private backend: ProviderManagerBackend) {
    this.snapshot = structuredClone(snapshot);
    this.draft = structuredClone(snapshot.saved);
    this.draftLimits = structuredClone(snapshot.anysearchLimits);
    this.customLimits = { ...snapshot.anysearchLimits, tier: "custom" };
    if (snapshot.pendingApply) {
      this.notice = "Saved but not active. Ctrl+S retries application.";
      this.noticeTone = "warning";
    }
    if (snapshot.configurationIssue) {
      this.notice = snapshot.configurationIssue;
      this.noticeTone = "error";
    }
  }
  get modeDirty(): boolean { return !equalChoice(this.draft, this.snapshot.saved); }
  get limitsDirty(): boolean { return !equalLimits(this.draftLimits, this.snapshot.anysearchLimits); }
  get dirty(): boolean { return this.modeDirty || this.limitsDirty; }
  get target(): ResolvedChoice { return resolveChoice(this.snapshot, this.draft); }
  get canApply(): boolean { return this.dirty || this.snapshot.pendingApply; }
  choose(mode: ProviderMode): void {
    if (this.applying || this.disposed) return;
    this.draft = { kind: "override", mode };
    this.notice = this.dirty ? "Pending explicit selection. Ctrl+S applies it." : "This explicit selection is already saved.";
    this.noticeTone = this.dirty ? "warning" : "muted";
  }
  useDefault(): void {
    if (this.applying || this.disposed) return;
    this.draft = { kind: "default" };
    this.notice = this.dirty ? "Pending: restore default Auto. Ctrl+S applies it." : "Already using default Auto.";
    this.noticeTone = this.dirty ? "warning" : "muted";
  }
  cycleTier(): void {
    if (this.applying || this.disposed) return;
    this.draftLimits = this.draftLimits.tier === "free" ? { ...anysearchPresets.developer } :
      this.draftLimits.tier === "developer" ? { ...this.customLimits } : { ...anysearchPresets.free };
    this.notice = "AnySearch budget staged. Ctrl+S applies it; this does not change your service account plan.";
    this.noticeTone = this.dirty ? "warning" : "muted";
  }
  setCustomLimit(field: "dailyRequests" | "qps", text: string): boolean {
    if (this.applying || this.disposed) return false;
    const value = parseRequestLimit(text);
    if (value === undefined) {
      this.notice = "Enter a positive whole number; zero, decimals and unsafe integers are not allowed.";
      this.noticeTone = "error";
      return false;
    }
    if (value !== this.draftLimits[field]) {
      this.draftLimits = { ...this.draftLimits, tier: "custom", [field]: value };
      this.customLimits = { ...this.draftLimits };
    }
    this.notice = this.limitsDirty ? "Custom budget staged. Ctrl+S applies it; provider limits still apply." : "Budget unchanged.";
    this.noticeTone = this.dirty ? "warning" : "muted";
    return true;
  }
  dispose(): void { this.disposed = true; }
  async refresh(): Promise<void> {
    if (this.applying || this.disposed) return;
    if (this.dirty) {
      this.notice = "Draft retained. Close and reopen to discard it and reload disk configuration.";
      this.noticeTone = "warning"; return;
    }
    this.applying = true;
    try {
      const snapshot = await this.backend.open();
      if (this.disposed) return;
      this.snapshot = structuredClone(snapshot);
      this.draft = structuredClone(snapshot.saved);
      this.draftLimits = structuredClone(snapshot.anysearchLimits);
      this.customLimits = { ...snapshot.anysearchLimits, tier: "custom" };
      this.notice = snapshot.configurationIssue ?? (snapshot.pendingApply ? "Disk configuration refreshed. Ctrl+S applies it to this session." : "Configuration refreshed; active route unchanged.");
      this.noticeTone = snapshot.configurationIssue ? "error" : snapshot.pendingApply ? "warning" : "muted";
    } catch { this.notice = "Configuration refresh failed."; this.noticeTone = "error"; }
    finally { this.applying = false; }
  }
  async apply(): Promise<ApplyOutcome | undefined> {
    if (this.applying || this.disposed) return;
    if (!this.canApply) { this.notice = "No pending changes."; this.noticeTone = "muted"; return; }
    if (!this.target.ready) { this.notice = this.target.reason; this.noticeTone = "error"; return; }
    this.applying = true;
    this.notice = "Applying…";
    this.noticeTone = "muted";
    const choice = structuredClone(this.draft);
    const limits = structuredClone(this.draftLimits);
    try {
      const result = await this.backend.apply(choice, this.snapshot.revision, limits);
      if (this.disposed) return;
      this.snapshot = structuredClone(result.snapshot);
      this.draft = structuredClone(result.outcome === "applied" ? result.snapshot.saved : choice);
      this.draftLimits = structuredClone(result.outcome === "applied" ? result.snapshot.anysearchLimits : limits);
      this.notice = result.message;
      this.noticeTone = result.outcome === "applied" ? "success" : result.outcome === "busy" || result.outcome === "savedPendingApply" ? "warning" : "error";
      return result.outcome;
    } catch {
      if (!this.disposed) { this.notice = "Apply failed. Review the selection and retry."; this.noticeTone = "error"; }
    } finally { this.applying = false; }
  }
}
