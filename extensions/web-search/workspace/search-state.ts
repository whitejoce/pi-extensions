import type { SearchClient } from "../client.js";
import type { SearchDetails, SearchResult, XSearchDetails } from "../types.js";
import type { Capability } from "../capabilities.js";
import { createFetchDetails, formatFetchContent, searchContent, type FetchDetails } from "../render.js";
import { adapterSupports, type XDateWindow } from "../provider.js";
import { getDriver } from "../registry.js";
import { policyProviders, type RoutingPolicy } from "../routing.js";
import type { ProviderInfo } from "./state.js";
import { ApiError } from "../response.js";
import { fingerprint } from "../local-files.js";
import { searchCount, xDateWindows } from "../config-schema.js";

export interface ContextNote {
  id: string;
  kind: "search" | "page";
  sourceLabel?: string;
  title?: string;
  content: string;
}

export interface SearchRowDescriptor {
  kind: "query" | "provider" | "domains" | "capability" | "param" | "handles" | "window" | "count" | "result";
  name?: string;
  required?: boolean;
  description?: string;
  index?: number;
}

export interface SearchSessionOptions {
  staged?: boolean;
}

export function parseDomainTokens(raw: string): string[] {
  return [...new Set(
    raw
      .split(/[\s,]+/)
      .map(s => s.trim().toLowerCase())
      .filter(s => /^[a-z][a-z0-9_-]{0,63}$/.test(s)),
  )].slice(0, 10);
}

export class SearchSession {
  query = "";
  submittedQuery = "";
  providerChoice = "policy";
  domainsInput = "code, finance";
  discoveredFor = "";
  tag = "";
  paramValues: Record<string, string> = {};
  xaiHandles = "";
  xaiWindow: XDateWindow = "7d";
  searchCountOverride?: number;
  field = 0;

  results: SearchResult[] = [];
  selectedResultIds = new Set<string>();
  resultProviders: string[] = [];
  resultTag = "";
  xSummary?: { provider: string; query: string; summary: string; citations: XSearchDetails["citations"] };

  pageIndex: number | undefined;
  pagePart = 0;
  page?: FetchDetails;
  contextIndex: number | undefined;
  capabilities: Capability[] = [];
  notes: ContextNote[] = [];
  notice = "";
  busy = false;
  staged: boolean;
  onChange = () => {};

  private controller?: AbortController;
  private sequence = 0;
  private published = new Set<string>();
  private flushedNoteIds = new Set<string>();
  private pageProvider?: string;
  private revision: number;
  private rawParameter = "";

  constructor(
    private client: SearchClient,
    private signal: AbortSignal,
    private publish: (note: ContextNote) => void,
    private searched: (result: SearchDetails) => void,
    options: SearchSessionOptions = {},
  ) {
    this.revision = client.routeRevision;
    this.staged = options.staged ?? false;
  }

  get parameter(): string {
    if (!this.tag) return this.rawParameter;
    const populated: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.paramValues)) {
      if (v.trim() !== "") populated[k] = v;
    }
    if (Object.keys(populated).length) return JSON.stringify(populated);
    return this.rawParameter || "{}";
  }

  set parameter(value: string) {
    this.rawParameter = value;
    try {
      const parsed = JSON.parse(value || "{}") as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const next: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (v !== undefined && v !== null) next[k] = String(v);
        }
        this.paramValues = next;
      }
    } catch {
      // Preserve raw text so SearchSession validation catches invalid JSON cleanly.
    }
  }

  setStaged(staged: boolean): void {
    this.staged = staged;
  }

  syncRouting(): void {
    if (this.revision === this.client.routeRevision) return;
    this.revision = this.client.routeRevision;
    this.providerChoice = "policy";
    this.tag = "";
    this.rawParameter = "";
    this.paramValues = {};
    this.capabilities = [];
  }

  private selectableProviders(policy: RoutingPolicy, providers: ProviderInfo[]): ProviderInfo[] {
    const configured = providers.filter(p => p.configuration === "configured" && p.enabled !== false);
    if (policy.mode === "fixed") {
      const target = configured.find(p => p.id === policy.single);
      return target ? [target] : [];
    }
    const ordered: ProviderInfo[] = [];
    for (const id of policyProviders(policy)) {
      const match = configured.find(p => p.id === id);
      if (match) ordered.push(match);
    }
    for (const p of configured) {
      if (p.supportsXSearch && !ordered.some(item => item.id === p.id)) ordered.push(p);
    }
    return ordered;
  }

  selectedProviders(policy: RoutingPolicy, providers: ProviderInfo[]): string[] {
    const selectable = this.selectableProviders(policy, providers);
    if (policy.mode !== "auto" || this.providerChoice === "policy") {
      const firstSearch = selectable.find(p => p.supportsSearch !== false);
      return firstSearch ? [firstSearch.id] : [];
    }
    const match = selectable.find(p => p.id === this.providerChoice);
    return match ? [match.id] : [];
  }

  effectiveDriver(policy: RoutingPolicy, providers: ProviderInfo[]): string {
    const chosenId = this.selectedProviders(policy, providers)[0];
    if (!chosenId) return "deepseek";
    const info = providers.find(p => p.id === chosenId);
    return info?.driver ?? (getDriver(chosenId)?.driver ?? chosenId);
  }

  cycleProvider(policy: RoutingPolicy, providers: ProviderInfo[], direction: -1 | 1): void {
    const selectable = this.selectableProviders(policy, providers).map(p => p.id);
    const choices = policy.mode === "auto" ? ["policy", ...selectable] : ["policy"];
    this.providerChoice = choices[(Math.max(0, choices.indexOf(this.providerChoice)) + direction + choices.length) % choices.length]!;
    if (this.effectiveDriver(policy, providers) !== "anysearch") {
      this.tag = "";
      this.rawParameter = "";
      this.paramValues = {};
    }
  }

  selectedCapability(): Capability | undefined {
    return this.capabilities.find(c => c.tag === this.tag);
  }

  sortedCapabilityParams(): Array<{ name: string; description: string; required: boolean; sort_order: number }> {
    const cap = this.selectedCapability();
    if (!cap) return [];
    return Object.entries(cap.params)
      .sort((a, b) => a[1].sort_order - b[1].sort_order)
      .map(([name, def]) => ({ name, ...def }));
  }

  useCapability(index: number, policy: RoutingPolicy, providers: ProviderInfo[]): boolean {
    const available = this.selectableProviders(policy, providers).filter(p => (p.driver ?? p.id) === "anysearch");
    const capability = this.capabilities[index];
    if (!capability) return false;
    if (!available.length || (policy.mode === "fixed" && policy.single !== available[0]!.id)) {
      this.notice = "Applied routing does not allow AnySearch here. Save routing in Overview first.";
      return false;
    }
    this.providerChoice = policy.mode === "auto" ? available[0]!.id : "policy";
    this.tag = capability.tag;
    this.paramValues = {};
    this.rawParameter = "{}";
    this.field = 4;
    this.notice = "";
    return true;
  }

  cycleTag(policy: RoutingPolicy, providers: ProviderInfo[], direction: -1 | 1 = 1): void {
    if (this.effectiveDriver(policy, providers) !== "anysearch") return;
    if (!this.capabilities.length) {
      this.notice = "Edit Domains or browse AnySearch capabilities (C) first.";
      return;
    }
    const tags = ["", ...this.capabilities.map(c => c.tag)];
    const idx = Math.max(0, tags.indexOf(this.tag));
    this.tag = tags[(idx + direction + tags.length) % tags.length]!;
    this.paramValues = {};
    this.rawParameter = this.tag ? "{}" : "";
  }

  cycleXWindow(direction: -1 | 1 = 1): void {
    const idx = xDateWindows.indexOf(this.xaiWindow);
    this.xaiWindow = xDateWindows[(Math.max(0, idx) + direction + xDateWindows.length) % xDateWindows.length]!;
  }

  cycleCount(direction: -1 | 1 = 1): void {
    const cur = this.searchCountOverride ?? this.client.deepseekSearchCount;
    this.searchCountOverride = Math.max(searchCount.min, Math.min(searchCount.max, cur + direction));
  }

  rowDescriptors(policy: RoutingPolicy, providers: ProviderInfo[]): SearchRowDescriptor[] {
    const driver = this.effectiveDriver(policy, providers);
    const rows: SearchRowDescriptor[] = [{ kind: "query" }, { kind: "provider" }];
    if (driver === "anysearch") {
      rows.push({ kind: "domains" }, { kind: "capability" });
      for (const param of this.sortedCapabilityParams()) {
        rows.push({ kind: "param", name: param.name, required: param.required, description: param.description });
      }
    } else if (driver === "xai") {
      rows.push({ kind: "handles" }, { kind: "window" });
    } else {
      rows.push({ kind: "count" });
    }
    this.results.forEach((_r, index) => rows.push({ kind: "result", index }));
    return rows;
  }

  private async job(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.busy) return;
    const controller = new AbortController();
    this.controller = controller;
    this.busy = true;
    this.notice = "Working… Esc cancels";
    this.onChange();
    const signal = AbortSignal.any([this.signal, controller.signal]);
    try {
      signal.throwIfAborted();
      await work(signal);
    } catch (error) {
      this.notice = signal.aborted
        ? "Cancelled."
        : error instanceof SyntaxError
          ? "Params must be a valid JSON object."
          : error instanceof ApiError
            ? `HTTP ${error.status}: ${error.message}`
            : "Request failed. Review the provider configuration or parameters.";
    } finally {
      this.busy = false;
      this.controller = undefined;
      this.onChange();
    }
  }

  private addNote(note: ContextNote): void {
    this.signal.throwIfAborted();
    if (!this.staged) {
      this.publish(note);
      this.flushedNoteIds.add(note.id);
    }
    const existing = this.notes.findIndex(n => n.id === note.id);
    if (existing >= 0) this.notes[existing] = note;
    else this.notes.push(note);
    if (this.notes.length > 20) this.notes.shift();
    this.contextIndex = undefined;
  }

  flushQueuedNotes(): number {
    let flushed = 0;
    for (const note of this.notes) {
      if (this.flushedNoteIds.has(note.id)) continue;
      this.signal.throwIfAborted();
      this.publish(note);
      this.flushedNoteIds.add(note.id);
      flushed++;
    }
    return flushed;
  }

  loadCapabilities(domainsRaw?: string): Promise<void> {
    if (domainsRaw !== undefined) this.domainsInput = domainsRaw.trim() || "code, finance";
    const tokens = parseDomainTokens(this.domainsInput);
    if (!tokens.length) {
      this.notice = "Supply 1–10 domain names (e.g. code, finance, academic).";
      this.onChange();
      return Promise.resolve();
    }
    this.domainsInput = tokens.join(", ");
    return this.job(async signal => {
      this.capabilities = await this.client.discover(tokens, signal);
      this.discoveredFor = this.domainsInput;
      signal.throwIfAborted();
      if (this.tag && !this.capabilities.some(c => c.tag === this.tag)) {
        this.tag = "";
        this.paramValues = {};
        this.rawParameter = "";
      }
      this.notice = `${this.capabilities.length} capabilities · ${this.domainsInput} · cached 1h`;
    });
  }

  private resultNoteId(index: number, item: SearchResult): string {
    return `res-${this.sequence}-${index}-${fingerprint(item.url)}`;
  }

  isResultSelected(index: number): boolean {
    const item = this.results[index];
    if (!item) return false;
    return this.selectedResultIds.has(this.resultNoteId(index, item));
  }

  toggleResultForContext(index: number): void {
    const item = this.results[index];
    if (!item) return;
    const noteId = this.resultNoteId(index, item);
    if (this.selectedResultIds.has(noteId)) {
      this.selectedResultIds.delete(noteId);
      this.notes = this.notes.filter(n => n.id !== noteId);
      this.notice = `Removed #${index + 1} from Agent context queue (${this.notes.length}).`;
      this.onChange();
      return;
    }
    this.selectedResultIds.add(noteId);
    const providerName = this.resultProviders[0] ?? "web";
    this.addNote({
      id: noteId,
      kind: "search",
      sourceLabel: providerName,
      title: item.title,
      content: `[${providerName}] ${item.title}\n${item.url}\n${item.summary}`,
    });
    this.notice = `Queued #${index + 1} for Agent next turn (${this.notes.length} queued).`;
    this.onChange();
  }

  pushAllResultsToContext(): void {
    let added = 0;
    const providerName = this.resultProviders[0] ?? "web";
    this.results.forEach((item, index) => {
      const noteId = this.resultNoteId(index, item);
      if (this.selectedResultIds.has(noteId)) return;
      this.selectedResultIds.add(noteId);
      this.addNote({
        id: noteId,
        kind: "search",
        sourceLabel: providerName,
        title: item.title,
        content: `[${providerName}] ${item.title}\n${item.url}\n${item.summary}`,
      });
      added++;
    });
    this.notice = added
      ? `Queued ${added} results for Agent (${this.notes.length} total).`
      : "All current results are already queued.";
    this.onChange();
  }

  removeCurrentContextNote(): void {
    if (this.contextIndex === undefined) return;
    const note = this.notes[this.contextIndex];
    if (!note) return;
    this.selectedResultIds.delete(note.id);
    this.notes.splice(this.contextIndex, 1);
    if (!this.notes.length) {
      this.contextIndex = undefined;
      this.notice = "Queued context cleared.";
    } else {
      this.contextIndex = Math.min(this.contextIndex, this.notes.length - 1);
      this.notice = `Removed queued note (${this.notes.length} left).`;
    }
    this.onChange();
  }

  clearContext(): void {
    this.selectedResultIds.clear();
    this.notes = [];
    this.contextIndex = undefined;
    this.notice = "Cleared queued Agent context.";
    this.onChange();
  }

  run(policy: RoutingPolicy, providers: ProviderInfo[]): Promise<void> {
    this.syncRouting();
    return this.job(async signal => {
      const driver = this.effectiveDriver(policy, providers);
      const selected = this.selectedProviders(policy, providers);
      const provider = this.providerChoice !== "policy" ? selected[0] : undefined;

      if (driver === "xai" && provider) {
        const xDetails = await this.client.searchX(
          this.query,
          { provider, allowedHandles: this.xaiHandles, dateWindow: this.xaiWindow },
          signal,
        );
        signal.throwIfAborted();
        const synthesized: SearchResult[] = xDetails.citations.map((cite, idx) => ({
          title: cite.title,
          url: cite.url,
          snippet: idx === 0 ? xDetails.summary : cite.title,
          summary: idx === 0 ? xDetails.summary.slice(0, 600) : cite.url,
          rerank_score: null,
          authority: null,
          site_name: "x.com",
          date: null,
        }));
        if (!synthesized.length) {
          synthesized.push({
            title: `X Search synthesis · ${xDetails.query}`,
            url: "https://x.com",
            snippet: xDetails.summary,
            summary: xDetails.summary.slice(0, 600),
            rerank_score: null,
            authority: null,
            site_name: "x.com",
            date: null,
          });
        }
        const wrapped: SearchDetails = {
          provider: xDetails.provider,
          query: xDetails.query,
          count: synthesized.length,
          results: synthesized,
          mirrors: synthesized.map(() => 0),
          ms: xDetails.ms,
          cached: xDetails.cached,
          costCny: xDetails.costCny,
        };
        this.xSummary = xDetails;
        this.accept(wrapped);
        this.notice = this.staged
          ? `${synthesized.length} X Search hit(s) · Space selects for Agent context.`
          : "X Search results added to context · agent will see them on its next turn.";
        return;
      }

      let params: Record<string, unknown> | undefined;
      if (this.tag) {
        if (this.rawParameter && !Object.keys(this.paramValues).length) {
          params = JSON.parse(this.rawParameter || "{}");
        } else {
          params = {};
          for (const [k, v] of Object.entries(this.paramValues)) {
            if (v.trim() !== "") params[k] = v.trim();
          }
        }
        if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Invalid params");
        const capability = this.selectedCapability();
        for (const [name, definition] of Object.entries(capability?.params ?? {})) {
          if (definition.required && (params[name] === undefined || params[name] === "")) {
            this.notice = `Required parameter: ${name}`;
            return;
          }
        }
      }

      const effectiveId = provider ?? this.client.availableProviders[0];
      const count = this.searchCountOverride ?? (effectiveId === "deepseek" ? this.client.deepseekSearchCount : searchCount.default);
      const result = await this.client.search(this.query, count, signal, {
        provider,
        ...(this.tag ? { tag: this.tag, params: params && Object.keys(params).length ? params : undefined } : {}),
      });
      signal.throwIfAborted();
      this.xSummary = undefined;
      this.accept(result);
      this.notice = this.staged
        ? result.errors?.length
          ? `${result.results.length} results (recovered) · Space selects for Agent context.`
          : `${result.results.length} results · Space selects for Agent, Enter reads page.`
        : result.errors?.length
          ? "Partial results added to context; inspect provider errors."
          : "Results added to context · agent will see them on its next turn.";
    });
  }

  accept(result: SearchDetails): void {
    this.sequence++;
    this.published.clear();
    this.submittedQuery = result.query;
    this.query = result.query;
    this.results = result.results;
    this.resultProviders = [result.provider ?? this.client.provider];
    this.resultTag = this.tag;
    this.pageIndex = undefined;
    this.page = undefined;
    this.field = Math.max(0, this.rowDescriptors(this.client.routingPolicy, []).findIndex(r => r.kind === "result"));
    this.searched(result);
    if (!this.staged) {
      this.addNote({ id: `search-${this.sequence}`, kind: "search", content: searchContent(result) });
    }
  }

  openResult(index: number): Promise<void> {
    const result = this.results[index];
    if (!result) return Promise.resolve();
    const firstProvider = this.resultProviders[0];
    const provider = firstProvider && getDriver(firstProvider) && !adapterSupports(getDriver(firstProvider)!, "web_fetch")
      ? undefined
      : firstProvider;
    return this.readPage(result.url, provider, index, 0);
  }

  readPage(url: string, provider: string | undefined, index = -1, offset = 0): Promise<void> {
    return this.job(async signal => {
      const page = await this.client.fetchPage(url, signal, provider);
      signal.throwIfAborted();
      const details = createFetchDetails(page, url, offset, 20_000);
      this.page = details;
      this.pageIndex = index;
      this.pagePart = Math.floor(details.offset / 20_000);
      this.pageProvider = page.provider ?? provider;
      if (!this.staged) {
        const id = fingerprint(`page-${this.sequence}-${this.pageProvider}-${url}-${details.offset}-${details.text}`);
        if (!this.published.has(id)) {
          this.addNote({
            id: `page-${this.sequence}-${details.offset}`,
            kind: "page",
            content: `Source: ${page.provider ?? provider}\n${formatFetchContent(details)}`,
          });
          this.published.add(id);
        }
        this.notice = "Displayed page segment is available to the agent.";
      } else {
        this.notice = "Page loaded · Space queues displayed segment for Agent.";
      }
    });
  }

  pushCurrentPageSegment(): void {
    if (!this.page) return;
    const segId = `page-${this.sequence}-${this.pageIndex ?? 0}-${this.page.offset}`;
    const existing = this.notes.findIndex(n => n.id === segId);
    if (existing >= 0) {
      this.notes.splice(existing, 1);
      this.notice = "Removed page segment from Agent context.";
    } else {
      this.addNote({
        id: segId,
        kind: "page",
        sourceLabel: this.pageProvider ?? "web",
        title: `${this.page.title} (offset ${this.page.offset})`,
        content: `Source: ${this.pageProvider ?? "web"}\n${formatFetchContent(this.page)}`,
      });
      this.notice = `Queued page segment (offset ${this.page.offset}) for Agent.`;
    }
    this.onChange();
  }

  nextPart(direction: -1 | 1): Promise<void> {
    if (!this.page || (direction > 0 && this.page.offset + this.page.length >= this.page.totalChars)) {
      return Promise.resolve();
    }
    return this.readPage(
      this.page.url,
      this.pageProvider,
      this.pageIndex,
      Math.max(0, this.page.offset + direction * 20_000),
    );
  }

  back(): void {
    this.pageIndex = undefined;
    this.page = undefined;
    this.notice = "";
  }

  cancel(): void { this.controller?.abort(); }
  showContext(): void { if (this.notes.length) this.contextIndex = this.notes.length - 1; }
  moveContext(direction: -1 | 1): void {
    if (this.contextIndex !== undefined) {
      this.contextIndex = Math.max(0, Math.min(this.notes.length - 1, this.contextIndex + direction));
    }
  }
}
