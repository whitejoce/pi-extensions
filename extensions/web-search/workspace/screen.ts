/** Production workspace: v1+ UI with Overview routing, dynamic Search workbench, and peer driver tabs. */
import { decodePrintableKey, Input, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { type ApplyOutcome, parseRequestLimit, ProviderManagerState } from "./state.js";
import { searchCount } from "../config-schema.js";
import { modeLabel, policySummary, providerLabel, searchModes } from "./policy.js";
import { ProviderStyle } from "./style.js";
import { ProviderNavigation, type ProviderPage } from "./navigation.js";
import { ManagerKeys } from "./keys.js";
import { SearchSession } from "./search-state.js";
import { searchLines, capabilityLines } from "./search-view.js";

const cell = (text: string, width: number) => truncateToWidth(text, Math.max(0, width), "…", true);
const printableKey = (data: string): string | undefined =>
  decodePrintableKey(data) ?? (data.length === 1 && data.charCodeAt(0) >= 32 ? data : undefined);

export interface ProviderScreenOptions {
  badge?: string;
  page?: ProviderPage;
  keys?: ManagerKeys;
  search?: SearchSession;
  capabilities?: boolean;
}

type EditingTarget =
  | { scope: "search"; field: "query" | "domains" | "handles" }
  | { scope: "param"; name: string }
  | { scope: "provider"; providerId: string; field: "baseUrl" | "searchCount" | "dailyRequests" | "qps" | "allowedHandles" };

export class ProviderManagerScreen implements Component {
  private selected: number;
  private disposed = false;
  private hasFocus = false;
  private editor?: Input;
  private editing?: EditingTarget;
  private scroll = 0;
  private revealField = true;
  private navigation: ProviderNavigation;
  private help = false;
  private keys: ManagerKeys;
  readonly search: SearchSession;
  private catalog = false;
  private capabilityIndex = 0;

  get focused(): boolean { return this.hasFocus; }
  set focused(value: boolean) { this.hasFocus = value; if (this.editor) this.editor.focused = value; }

  onChange = () => {};
  onClose = () => {};
  onApplied = (_outcome: ApplyOutcome) => {};

  constructor(
    readonly state: ProviderManagerState,
    private style: ProviderStyle,
    private rows: () => number = () => 30,
    private options: ProviderScreenOptions = {},
  ) {
    this.selected = Math.max(0, searchModes.indexOf(state.draft.mode));
    this.navigation = new ProviderNavigation(options.page, state.providerIds);
    this.keys = options.keys ?? new ManagerKeys();
    if (!options.search) throw new Error("A search backend is required");
    this.search = options.search;
    this.search.onChange = () => { if (!this.disposed) { this.state.updateUsage(); this.onChange(); } };
    this.catalog = !!options.capabilities;
  }

  invalidate(): void { this.editor?.invalidate(); }
  dispose(): void { this.disposed = true; this.state.dispose(); this.search.cancel(); }
  get page(): ProviderPage { return this.navigation.page; }

  private switchPage(direction: -1 | 1): void {
    this.state.discard();
    this.selected = Math.max(0, searchModes.indexOf(this.state.draft.mode));
    this.editor = undefined;
    this.editing = undefined;
    this.catalog = false;
    this.navigation.field = 0;
    this.navigation.tab(direction);
    this.scroll = 0;
    this.revealField = true;
  }

  private openEditor(target: EditingTarget, prompt: string, initial: string): void {
    this.editing = target;
    this.editor = new Input({ prompt });
    this.editor.setValue(initial);
    this.editor.focused = this.hasFocus;
    this.revealField = true;
    this.state.notice = "";
  }

  private handleEditorInput(data: string): void {
    if (!this.editor || !this.editing) return;
    const cancel = !matchesKey(data, "q") && this.keys.matches(data, "cancel");
    if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      if (this.editing.scope === "search" && this.editing.field === "query") {
        this.search.query = this.editor.getValue();
      }
      this.editor = undefined;
      this.editing = undefined;
      this.switchPage(matchesKey(data, "shift+tab") ? -1 : 1);
      this.onChange();
      return;
    }
    if (cancel) {
      this.editor = undefined;
      this.editing = undefined;
      this.state.notice = "Edit cancelled.";
      this.state.noticeTone = "muted";
      this.onChange();
      return;
    }
    if (this.keys.matches(data, "submit") || (this.editing.scope === "provider" && matchesKey(data, "ctrl+s"))) {
      const value = this.editor.getValue();
      const target = this.editing;
      if (target.scope === "search") {
        this.editor = undefined;
        this.editing = undefined;
        if (target.field === "query") {
          this.search.query = value;
          void this.search.run(this.state.snapshot.activePolicy, this.state.snapshot.providers);
        } else if (target.field === "domains") {
          void this.search.loadCapabilities(value);
        } else if (target.field === "handles") {
          this.search.xaiHandles = value.trim();
        }
        this.onChange();
        return;
      }
      if (target.scope === "param") {
        if (value.trim()) this.search.paramValues[target.name] = value.trim();
        else delete this.search.paramValues[target.name];
        this.editor = undefined;
        this.editing = undefined;
        this.onChange();
        return;
      }
      if (target.scope === "provider") {
        let valid = false;
        if (target.field === "baseUrl") valid = this.state.setProviderBaseUrl(target.providerId, value);
        else if (target.field === "searchCount") valid = this.state.setDeepSeekSearchCount(parseRequestLimit(value), target.providerId);
        else if (target.field === "allowedHandles") {
          this.state.setXaiHandles(target.providerId, value);
          valid = true;
        } else {
          valid = this.state.setCustomLimit(target.field, value, target.providerId);
        }
        if (valid) {
          this.editor = undefined;
          this.editing = undefined;
          if (matchesKey(data, "ctrl+s")) { void this.applyChanges(); return; }
        }
        this.onChange();
        return;
      }
    }
    this.editor.handleInput(data);
    this.onChange();
  }

  private searchInput(data: string): void {
    const key = printableKey(data);
    const lower = key?.toLowerCase();
    if (this.search.contextIndex !== undefined) {
      if (matchesKey(data, "backspace")) this.search.contextIndex = undefined;
      else if (matchesKey(data, "delete") || lower === "x") {
        if (key === "X") this.search.clearContext();
        else this.search.removeCurrentContextNote();
      } else if (matchesKey(data, "left") || matchesKey(data, "right")) {
        this.search.moveContext(matchesKey(data, "left") ? -1 : 1);
        this.scroll = 0;
      } else if (this.keys.matches(data, "up") || this.keys.matches(data, "down")) {
        this.scroll = Math.max(0, this.scroll + (this.keys.matches(data, "up") ? -1 : 1));
      }
      this.onChange();
      return;
    }

    if (lower === "v") {
      this.search.showContext();
      this.scroll = 0;
      this.onChange();
      return;
    }

    if (this.search.pageIndex !== undefined) {
      if (matchesKey(data, "backspace")) this.search.back();
      else if (matchesKey(data, "space")) this.search.pushCurrentPageSegment();
      else if (matchesKey(data, "left") || matchesKey(data, "right")) {
        void this.search.nextPart(matchesKey(data, "left") ? -1 : 1);
      } else if (this.keys.matches(data, "up") || this.keys.matches(data, "down")) {
        this.scroll = Math.max(0, this.scroll + (this.keys.matches(data, "up") ? -1 : 1));
      }
      this.onChange();
      return;
    }

    const rows = this.search.rowDescriptors(this.state.snapshot.activePolicy, this.state.snapshot.providers);
    this.search.field = Math.max(0, Math.min(Math.max(0, rows.length - 1), this.search.field));
    const current = rows[this.search.field];

    if (matchesKey(data, "ctrl+enter")) {
      void this.search.run(this.state.snapshot.activePolicy, this.state.snapshot.providers);
    } else if (lower === "a") {
      this.search.pushAllResultsToContext();
    } else if (lower === "x") {
      this.search.clearContext();
    } else if (this.keys.matches(data, "up") || this.keys.matches(data, "down")) {
      const dir = this.keys.matches(data, "up") ? -1 : 1;
      this.search.field = Math.max(0, Math.min(Math.max(0, rows.length - 1), this.search.field + dir));
    } else if (matchesKey(data, "left") || matchesKey(data, "right")) {
      const dir = matchesKey(data, "left") ? -1 : 1;
      if (current?.kind === "provider") {
        this.search.cycleProvider(this.state.snapshot.activePolicy, this.state.snapshot.providers, dir);
      } else if (current?.kind === "capability") {
        this.search.cycleTag(this.state.snapshot.activePolicy, this.state.snapshot.providers, dir);
      } else if (current?.kind === "window") {
        this.search.cycleXWindow(dir);
      } else if (current?.kind === "count") {
        this.search.cycleCount(dir);
      }
    } else if (matchesKey(data, "space")) {
      if (current?.kind === "result") {
        this.search.toggleResultForContext(current.index!);
      } else if (current?.kind === "provider") {
        this.search.cycleProvider(this.state.snapshot.activePolicy, this.state.snapshot.providers, 1);
      } else if (current?.kind === "capability") {
        this.search.cycleTag(this.state.snapshot.activePolicy, this.state.snapshot.providers, 1);
      }
    } else if (this.keys.matches(data, "confirm")) {
      if (current?.kind === "query") {
        this.openEditor({ scope: "search", field: "query" }, "Query: ", this.search.query);
      } else if (current?.kind === "provider") {
        this.search.cycleProvider(this.state.snapshot.activePolicy, this.state.snapshot.providers, 1);
      } else if (current?.kind === "domains") {
        this.openEditor({ scope: "search", field: "domains" }, "Domains: ", this.search.domainsInput);
      } else if (current?.kind === "capability") {
        this.search.cycleTag(this.state.snapshot.activePolicy, this.state.snapshot.providers, 1);
      } else if (current?.kind === "param") {
        this.openEditor({ scope: "param", name: current.name! }, `.${current.name}: `, this.search.paramValues[current.name!] ?? "");
      } else if (current?.kind === "handles") {
        this.openEditor({ scope: "search", field: "handles" }, "Handles: ", this.search.xaiHandles);
      } else if (current?.kind === "window") {
        this.search.cycleXWindow(1);
      } else if (current?.kind === "count") {
        this.search.cycleCount(1);
      } else if (current?.kind === "result") {
        void this.search.openResult(current.index!);
      }
    }
    this.scroll = 0;
    this.revealField = true;
    this.onChange();
  }

  private async applyChanges(): Promise<void> {
    if (this.disposed || this.state.applying || this.page === "search" || this.catalog) return;
    const pending = this.state.apply(this.page);
    this.onChange();
    const outcome = await pending;
    if (this.disposed) return;
    if (outcome === "applied") this.search.syncRouting();
    if (outcome) this.onApplied(outcome);
    this.onChange();
  }

  private refresh(): void {
    const pending = this.state.refresh();
    this.onChange();
    void pending.then(() => {
      if (this.disposed) return;
      const fields = this.state.providerFields(this.page);
      if (fields.length) this.navigation.field = Math.min(this.navigation.field, fields.length - 1);
      this.scroll = 0;
      this.revealField = true;
      this.onChange();
    });
  }

  private triggerTest(providerId: string): void {
    const pending = this.state.testConnection(providerId);
    this.onChange();
    void pending.then(() => {
      if (!this.disposed) this.onChange();
    });
  }

  handleInput(data: string): void {
    if (this.disposed || this.state.applying) return;
    if (matchesKey(data, "ctrl+c")) { this.onClose(); return; }

    const quitKey = matchesKey(data, "q");
    const quit = quitKey && !this.editor;
    const cancel = !quitKey && this.keys.matches(data, "cancel");

    if (this.search.busy && (cancel || quit)) {
      this.search.cancel();
      return;
    }
    if (this.editor && this.editing) {
      this.handleEditorInput(data);
      return;
    }

    if (cancel || quit) {
      if (this.help) this.help = false;
      else if (this.catalog) this.catalog = false;
      else if (this.page === "search" && this.search.contextIndex !== undefined) this.search.contextIndex = undefined;
      else if (this.page === "search" && this.search.pageIndex !== undefined) this.search.back();
      else { this.onClose(); return; }
      this.scroll = 0;
      this.onChange();
      return;
    }

    const key = printableKey(data);
    const lower = key?.toLowerCase();

    if (key === "?") {
      this.help = !this.help;
      this.scroll = 0;
      this.onChange();
      return;
    }

    if (this.help) {
      if (this.keys.matches(data, "up") || this.keys.matches(data, "down")) {
        this.scroll = Math.max(0, this.scroll + (this.keys.matches(data, "up") ? -1 : 1));
        this.onChange();
      }
      return;
    }

    if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      this.switchPage(matchesKey(data, "shift+tab") ? -1 : 1);
      this.onChange();
      return;
    }
    if (matchesKey(data, "ctrl+s")) { void this.applyChanges(); return; }
    if (matchesKey(data, "f5")) { if (this.page !== "search" && !this.catalog) this.refresh(); return; }
    if (this.keys.matches(data, "pageDown") || this.keys.matches(data, "pageUp")) {
      this.scroll = Math.max(0, this.scroll + (this.keys.matches(data, "pageDown") ? 6 : -6));
      this.onChange();
      return;
    }

    if (this.page === "search") {
      this.searchInput(data);
      return;
    }

    const currentProvider = this.state.snapshot.providers.find(p => p.id === this.page);
    if (currentProvider?.driver === "anysearch" && lower === "c") {
      this.catalog = !this.catalog;
      if (this.catalog && !this.search.capabilities.length) void this.search.loadCapabilities();
      this.scroll = 0;
      this.onChange();
      return;
    }

    if (this.catalog) {
      if (matchesKey(data, "backspace")) this.catalog = false;
      else if (this.keys.matches(data, "up") || this.keys.matches(data, "down")) {
        this.capabilityIndex = Math.max(0, Math.min(this.search.capabilities.length - 1, this.capabilityIndex + (this.keys.matches(data, "up") ? -1 : 1)));
      } else if (this.keys.matches(data, "confirm")) {
        if (this.search.useCapability(this.capabilityIndex, this.state.snapshot.activePolicy, this.state.snapshot.providers)) {
          this.state.discard();
          this.catalog = false;
          this.navigation.page = "search";
        } else {
          this.state.notice = this.search.notice;
          this.state.noticeTone = "warning";
        }
      }
      this.scroll = 0;
      this.revealField = true;
      this.onChange();
      return;
    }

    if (matchesKey(data, "ctrl+r")) {
      this.state.reset();
      this.selected = Math.max(0, searchModes.indexOf(this.state.draft.mode));
      const fields = this.state.providerFields(this.page);
      if (fields.length) this.navigation.field = Math.min(this.navigation.field, fields.length - 1);
      this.scroll = 0;
      this.revealField = true;
      this.onChange();
      return;
    }

    if (this.page === "overview") {
      if (matchesKey(data, "left") || matchesKey(data, "right") || key === "[" || key === "]") {
        const dir = matchesKey(data, "left") || key === "[" ? -1 : 1;
        if (this.selected === searchModes.length) this.state.cycleRecovery();
        else this.state.cycleRoutingOption(searchModes[this.selected], dir);
      } else if (this.keys.matches(data, "up") || this.keys.matches(data, "down")) {
        this.selected = Math.max(0, Math.min(searchModes.length, this.selected + (this.keys.matches(data, "up") ? -1 : 1)));
        this.scroll = 0;
        this.revealField = true;
      } else if (this.keys.matches(data, "confirm") || matchesKey(data, "space")) {
        if (this.selected === searchModes.length) this.state.cycleRecovery();
        else this.state.choose(searchModes[this.selected]!);
      } else return;
      this.onChange();
      return;
    }

    // Provider pages
    if (!currentProvider) return;
    const fields = this.state.providerFields(currentProvider.id);
    this.navigation.field = Math.max(0, Math.min(Math.max(0, fields.length - 1), this.navigation.field));
    const activeField = fields[this.navigation.field];
    const draft = this.state.draftProviders[currentProvider.id];

    if (lower === "t" && !this.editor) {
      this.triggerTest(currentProvider.id);
      return;
    }
    if (currentProvider.driver === "anysearch" && lower === "d") {
      this.openEditor({ scope: "provider", providerId: currentProvider.id, field: "dailyRequests" }, "Daily budget: ", String(draft?.limits?.dailyRequests ?? 1000));
      this.onChange();
      return;
    }

    if (this.keys.matches(data, "up") || this.keys.matches(data, "down")) {
      this.navigation.moveField(this.keys.matches(data, "up") ? -1 : 1, fields.length);
      this.scroll = 0;
      this.revealField = true;
    } else if (matchesKey(data, "left") || matchesKey(data, "right")) {
      const dir = matchesKey(data, "left") ? -1 : 1;
      if (activeField === "enabled") this.state.toggleProviderEnabled(currentProvider.id);
      else if (activeField === "searchCount") {
        const next = (draft?.searchCount ?? searchCount.default) + dir;
        this.state.setDeepSeekSearchCount(Math.max(searchCount.min, Math.min(searchCount.max, next)), currentProvider.id);
      } else if (activeField === "tier") {
        this.state.cycleTier(dir, currentProvider.id);
        const updatedFields = this.state.providerFields(currentProvider.id);
        this.navigation.field = Math.min(this.navigation.field, updatedFields.length - 1);
      } else if (activeField === "dateWindow") {
        this.state.cycleXaiWindow(currentProvider.id, dir);
      } else if (activeField === "imageUnderstanding") {
        this.state.toggleXaiImage(currentProvider.id);
      } else if (activeField === "dailyRequests" || activeField === "qps") {
        if (draft?.limits?.tier === "custom") {
          this.openEditor(
            { scope: "provider", providerId: currentProvider.id, field: activeField },
            activeField === "dailyRequests" ? "Daily budget: " : "QPS / Key: ",
            String(draft.limits[activeField]),
          );
        }
      }
      this.revealField = true;
    } else if (this.keys.matches(data, "confirm") || matchesKey(data, "space")) {
      if (activeField === "enabled") this.state.toggleProviderEnabled(currentProvider.id);
      else if (activeField === "baseUrl") {
        this.openEditor({ scope: "provider", providerId: currentProvider.id, field: "baseUrl" }, "Base URL: ", draft?.baseUrl ?? "");
      } else if (activeField === "searchCount") {
        this.openEditor({ scope: "provider", providerId: currentProvider.id, field: "searchCount" }, `Search results (${searchCount.min}–${searchCount.max}): `, String(draft?.searchCount ?? searchCount.default));
      } else if (activeField === "tier") {
        this.state.cycleTier(1, currentProvider.id);
      } else if (activeField === "dailyRequests" || activeField === "qps") {
        if (draft?.limits?.tier === "custom") {
          this.openEditor(
            { scope: "provider", providerId: currentProvider.id, field: activeField },
            activeField === "dailyRequests" ? "Daily budget: " : "QPS / Key: ",
            String(draft.limits[activeField]),
          );
        } else {
          this.state.notice = "Select Custom tier to edit limits.";
          this.state.noticeTone = "muted";
        }
      } else if (activeField === "allowedHandles") {
        this.openEditor({ scope: "provider", providerId: currentProvider.id, field: "allowedHandles" }, "Allowed handles: ", draft?.allowedHandles ?? "");
      } else if (activeField === "dateWindow") {
        this.state.cycleXaiWindow(currentProvider.id, 1);
      } else if (activeField === "imageUnderstanding") {
        this.state.toggleXaiImage(currentProvider.id);
      } else if (activeField === "test") {
        this.triggerTest(currentProvider.id);
        return;
      }
    } else return;

    this.onChange();
  }

  private tabs(width: number): string {
    const gap = width < 50 ? " " : "  ";
    return this.style.muted("View: ") + this.navigation.allPages.map((page, idx) => {
      const label = page === "overview"
        ? (width < 50 ? "Main" : "Overview")
        : page === "search"
          ? "Search"
          : width < 50
            ? (page === "deepseek" ? "DS" : page === "anysearch" ? "Any" : page === "xai" ? "X" : page.slice(0, 4))
            : (this.state.snapshot.providers.find(p => p.id === page)?.label ?? providerLabel(page));
      const rendered = page === this.page && !this.help ? this.style.accent(label) : this.style.muted(label);
      return (idx === 2 ? this.style.muted("|" + gap) : "") + rendered;
    }).join(gap);
  }

  private overviewLines(width: number): string[] {
    const nameWidth = width >= 54 ? 13 : 11;
    const routeWidth = 30;
    const lines = [this.style.accent("Routing"), ""];
    for (const [index, mode] of searchModes.entries()) {
      const selected = this.state.draft.mode === mode;
      const focused = index === this.selected;
      let label = `${selected ? "●" : "○"} ${modeLabel(mode)}`;
      if (focused) label = this.style.focus(this.style.accent(label));

      const candidates = this.state.routingProviders(mode);
      let route = candidates.map(providerLabel).join(" → ");
      if (route) route = mode === "auto" ? this.style.accent(route) : this.style.dim(route);
      const hint = width >= 92
        ? " " + this.style.dim(mode === "auto" ? "Priority order (←→ rotate)" : "Pin one provider (←→ switch)")
        : "";
      lines.push(`${focused ? this.style.accent("→") : " "}  ${cell(label, nameWidth)} ${width >= 90 ? cell(route, routeWidth) : route}${hint}`);
    }

    const fixed = this.state.draft.mode === "fixed";
    const recovery = fixed
      ? "Stop on failure"
      : this.state.draft.recovery === "stop"
        ? "Stop on failure"
        : "Try next healthy provider";
    const recoveryText = `Recovery     ${recovery}`;
    lines.push(
      "",
      this.selected === searchModes.length
        ? this.style.accent("→  ") + this.style.focus(fixed ? this.style.dim(recoveryText) : this.style.accent(recoveryText))
        : "   " + (fixed ? this.style.dim(recoveryText) : this.style.accent(recoveryText)),
    );

    const snapshot = this.state.snapshot;
    const providerPills = snapshot.providers.map(p => {
      const icon = p.enabled === false
        ? this.style.dim("○")
        : p.configuration !== "configured" || p.health?.status === "quota_exhausted" || p.health?.status === "cooldown"
          ? this.style.tone("!", "warning")
          : this.style.tone("✓", "success");
      return `${p.label} ${icon}`;
    }).join(" · ");

    const unknownSuffix = snapshot.unknownCalls ? ` · ${snapshot.unknownCalls} unknown cost` : "";
    lines.push(
      "",
      this.style.muted("Dashboard"),
      this.style.dim(`   Active       ${policySummary(snapshot.activePolicy)}`),
      `   ${this.style.dim("Providers")}    ${providerPills}`,
      this.style.dim(`   Usage        ${snapshot.dailyCalls}/${snapshot.dailyLimit || "off"} today · ¥${snapshot.knownCostCny.toFixed(3)} known · ${snapshot.cacheHits ?? 0} cache${unknownSuffix}`),
      this.style.dim(`   Context      ${this.search.notes.length} queued message(s) · V in Search to inspect`),
    );
    if (snapshot.lastError) lines.push(this.style.tone(`   Last error   ${snapshot.lastError}`, "error"));
    return lines;
  }

  private configurationLines(width: number): string[] {
    const p = this.state.snapshot.providers.find(item => item.id === this.page);
    const draft = this.state.draftProviders[this.page];
    if (!p || !draft) return [this.style.tone("Provider configuration unavailable", "error")];

    const labelWidth = width >= 70 ? 18 : width >= 42 ? 15 : 10;
    const fields = this.state.providerFields(p.id);
    const saved = this.state.savedProviders[p.id];

    const row = (fieldIndex: number, label: string, value: string, dirty = false) => {
      const focused = this.navigation.field === fieldIndex;
      let text = dirty ? this.style.tone(value, "warning") : this.style.accent(value);
      if (focused) text = this.style.focus(this.style.accent(text));
      return `${focused ? this.style.accent("→") : " "}  ${cell(label, labelWidth)} ${text}`;
    };
    const usage = (label: string, value: string) => this.style.muted(`   ${cell(label, labelWidth)} `) + value;

    const problems: string[] = [];
    if (draft.enabled !== false) {
      if (p.configuration === "missing") problems.push(p.issue ?? "Missing API key · see ? help for auth file paths");
      else if (p.configuration === "invalid" && p.issue) problems.push(p.issue);
    }

    const lines: string[] = [];
    if (p.driver === "anysearch") lines.push(this.style.accent("Plan & limits"));
    else lines.push(this.style.accent(`${p.label} settings`));

    if (problems.length) lines.push(...problems.map(issue => this.style.tone(issue, "error")), "");

    fields.forEach((field, idx) => {
      if (field === "enabled") {
        lines.push(row(idx, "Enabled", draft.enabled ? "On" : "Off", draft.enabled !== saved?.enabled));
      } else if (field === "baseUrl") {
        lines.push(row(idx, "Base URL", draft.baseUrl, draft.baseUrl !== saved?.baseUrl));
      } else if (field === "searchCount") {
        const val = draft.searchCount ?? this.state.draftSearchCount;
        lines.push(row(idx, width < 42 ? "Results" : "Search results", String(val), val !== this.state.snapshot.deepseekSearchCount));
      } else if (field === "tier") {
        const limits = draft.limits ?? this.state.draftLimits;
        lines.push(row(idx, "Tier", limits.tier.toUpperCase(), limits.tier !== this.state.snapshot.anysearchLimits.tier));
      } else if (field === "dailyRequests") {
        const limits = draft.limits ?? this.state.draftLimits;
        lines.push(row(idx, width < 42 ? "Daily" : "Daily allowance", `${limits.dailyRequests.toLocaleString("en-US")}/day`, limits.dailyRequests !== this.state.snapshot.anysearchLimits.dailyRequests));
      } else if (field === "qps") {
        const limits = draft.limits ?? this.state.draftLimits;
        lines.push(row(idx, width < 42 ? "QPS/key" : "QPS per Key", String(limits.qps), limits.qps !== this.state.snapshot.anysearchLimits.qps));
      } else if (field === "allowedHandles") {
        lines.push(row(idx, "Allowed handles", draft.allowedHandles || "(all handles)", draft.allowedHandles !== saved?.allowedHandles));
      } else if (field === "dateWindow") {
        lines.push(row(idx, "Date window", draft.dateWindow ?? "7d", draft.dateWindow !== saved?.dateWindow));
      } else if (field === "imageUnderstanding") {
        lines.push(row(idx, "Image input", draft.imageUnderstanding ? "On" : "Off", draft.imageUnderstanding !== saved?.imageUnderstanding));
      } else if (field === "test") {
        const h = p.health;
        const status = !draft.enabled
          ? "Disabled"
          : p.configuration !== "configured"
            ? p.configuration === "invalid" ? "! Invalid config" : "! Missing key"
            : h?.status === "quota_exhausted"
              ? "! Quota (402)"
              : h?.status === "cooldown"
                ? "! Cooldown"
                : `✓ Healthy${h?.latencyMs !== undefined ? ` (${h.latencyMs}ms)` : ""}`;
        lines.push(row(idx, "Connection", `${status} · [T] Test`));
      }
    });

    lines.push(
      "",
      this.style.muted("Usage in Pi"),
      usage("Auth", `${p.credentialSource} · ${p.authReference}`),
      usage("Capabilities", p.capabilitiesSummary ?? p.capabilities ?? "Search"),
      ...(p.driver === "anysearch" ? [this.style.accent("   C to browse capabilities")] : []),
      ...(p.dedicatedTool ? [usage("Tool", `${p.dedicatedTool} (deferred)`)] : []),
    );
    return lines;
  }

  private helpLines(): string[] {
    const providers = this.state.snapshot.providers;
    const sample = providers[0];
    return [
      this.style.accent("Connection Paths, Endpoints & Shortcuts"),
      this.style.dim("Static paths and endpoints are shown here so main tabs stay focused on live controls."),
      "",
      this.style.muted("Files"),
      `  Config     ${sample?.configurationFile ?? "~/.pi/agent/web_search.json"}`,
      `  Auth       ~/.pi/agent/auth.json  |  ~/.pi/agent/web_search_auth.json`,
      "",
      this.style.muted("Provider Endpoints"),
      ...providers.map(p => {
        const ops = [
          p.searchUrl ? `POST ${new URL(p.searchUrl).pathname}` : undefined,
          p.fetchUrl ? `POST ${new URL(p.fetchUrl).pathname}` : undefined,
          p.driver === "anysearch" ? "GET /v1/sub-domains" : undefined,
          p.xSearchUrl ? `POST ${new URL(p.xSearchUrl).pathname} (x_search)` : undefined,
        ].filter(Boolean).join(", ");
        return `  ${p.label.padEnd(16)} ${p.baseUrl ?? p.endpointLabel}  ${this.style.dim(`(${ops})`)}`;
      }),
      "",
      this.style.muted("Keybindings"),
      "  Tab / Shift+Tab  Switch pages · Ctrl+S apply · Ctrl+R reset · F5 refresh · ? close",
      "  Overview         ↑↓ row · ←→ rotate Auto order / Fixed target / Recovery · Enter select",
      "  Search           Enter edit/open · Space toggle ● context · A all · V inspect · X clear",
      "  Provider tab     ↑↓ row · ←→/Enter edit · T test live connection · C capabilities (AnySearch)",
    ];
  }

  private operationHints(width: number): string[] {
    if (this.editor) return wrapTextWithAnsi(this.style.dim("Enter confirm · Esc cancel edit"), width);
    if (this.help) return wrapTextWithAnsi(this.style.dim("↑↓ scroll · ? close help · Esc/q close"), width);
    const cancelKey = this.keys.cancelLabel();
    if (this.catalog || this.page === "search") {
      if (this.catalog) {
        return [
          `${this.keys.label("confirm")} use capability · ${cancelKey}/Backspace back`,
          `Tab view · ↑↓ move · ? paths/help`,
        ].flatMap(l => wrapTextWithAnsi(this.style.dim(l), width));
      }
      if (this.search.contextIndex !== undefined) {
        return [
          `←→ switch · Del/x remove · X clear · ${cancelKey}/Backspace back`,
          `↑↓ scroll · ? paths/help`,
        ].flatMap(l => wrapTextWithAnsi(this.style.dim(l), width));
      }
      if (this.search.pageIndex !== undefined) {
        return [
          `←→ page part · Space ● context · ${cancelKey}/Backspace results`,
          `↑↓ scroll · V inspect · ? paths/help`,
        ].flatMap(l => wrapTextWithAnsi(this.style.dim(l), width));
      }
      return [
        "Enter edit/read · Space ● context · A queue all · V inspect · X clear · Ctrl+Enter search",
        `Tab view · ↑↓ move · ←→ option · ? paths/help · ${cancelKey}/q close`,
      ].flatMap(l => wrapTextWithAnsi(this.style.dim(l), width));
    }
    if (this.page === "overview") {
      return [
        `Enter select · ←→ reorder/cycle · Ctrl+S save · Ctrl+R reset · ${cancelKey}/q close`,
        "Tab view · ↑↓ move · F5 refresh · ? paths/help",
      ].flatMap(l => wrapTextWithAnsi(this.style.dim(l), width));
    }
    return [
      `Enter/←→ edit · T test · Ctrl+S save · Ctrl+R reset · ${cancelKey}/q close`,
      "Tab view · ↑↓ move · F5 refresh · ? paths/help",
    ].flatMap(l => wrapTextWithAnsi(this.style.dim(l), width));
  }

  render(width: number): string[] {
    const w = Math.max(1, Math.floor(width));
    const height = Math.max(1, Math.floor(this.rows()));
    const badge = this.options.badge ?? (this.help ? "HELP" : this.state.dirty ? "UNSAVED" : "");
    const badgeWidth = Math.min(visibleWidth(badge), Math.max(0, w - 16));
    const header = cell("Web Search", badgeWidth ? w - badgeWidth - 1 : w) + (badgeWidth ? " " + this.style.dim(cell(badge, badgeWidth)) : "");
    const top = [this.style.border(w), header, this.tabs(w), ""];

    const rawBody = this.help
      ? this.helpLines()
      : this.catalog
        ? capabilityLines(this.search, this.capabilityIndex, this.style)
        : this.page === "search"
          ? searchLines(this.search, this.state.snapshot.activePolicy, this.state.snapshot.providers, this.style, w)
          : this.page === "overview"
            ? this.overviewLines(w)
            : this.configurationLines(w);
    const body = rawBody.flatMap(line => wrapTextWithAnsi(line, w));

    const pending = this.state.snapshot.pendingApply ? "Saved but not active" : "";
    const pendingHint = pending ? `${pending} · ${this.page !== "overview" ? "apply in Overview" : "Ctrl+S to retry"}` : "";
    const footer = [
      ...(this.editor ? this.editor.render(w) : []),
      ...(pendingHint ? wrapTextWithAnsi(this.style.dim(pendingHint), w) : []),
      ...this.operationHints(w),
      this.style.border(w),
    ];

    const message = (this.page === "search" || this.catalog) && !this.help
      ? this.search.notice
      : this.state.snapshot.pendingApply && this.state.notice.startsWith("Saved but not active")
        ? ""
        : this.state.notice;
    const notice = message ? wrapTextWithAnsi(this.style.tone(message, this.page === "search" ? "muted" : this.state.noticeTone), w).slice(0, 2) : [];

    const room = Math.max(0, height - top.length - footer.length - notice.length - 1);
    this.scroll = Math.min(this.scroll, Math.max(0, body.length - room));
    if (this.revealField && room > 0) {
      const field = body.findIndex(line => stripTerminalSequences(line).startsWith("→  "));
      if (field >= this.scroll + room) this.scroll = field - room + 1;
      else if (field >= 0 && field < this.scroll) this.scroll = field;
    }
    this.revealField = false;

    return [...top, ...body.slice(this.scroll, this.scroll + room), "", ...notice, ...footer]
      .slice(0, height)
      .map(line => truncateToWidth(line, w, "…"));
  }
}
