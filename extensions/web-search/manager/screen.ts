/** Shared provider screen. Receives only safe state; no credential or network access. */
import { Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { modeLabel, providerModes, resolveChoice, type ApplyOutcome, type ProviderMode, ProviderManagerState } from "./state.js";
import { ProviderStyle } from "./ui.js";
import { ProviderNavigation, type ProviderPage } from "./navigation.js";
const cell = (text: string, width: number) => truncateToWidth(text, Math.max(0, width), "…", true);
export interface ProviderScreenOptions { badge?: string; caption?: string; page?: ProviderPage }
export class ProviderManagerScreen implements Component {
  private selected: number;
  private disposed = false;
  private hasFocus = false;
  private editor?: Input;
  private editing?: "dailyRequests" | "qps";
  private scroll = 0;
  private navigation: ProviderNavigation;
  get focused(): boolean { return this.hasFocus; }
  set focused(value: boolean) { this.hasFocus = value; if (this.editor) this.editor.focused = value; }
  onChange = () => {};
  onClose = () => {};
  onApplied = (_outcome: ApplyOutcome) => {};
  onScene: ((direction: -1 | 1) => void) | undefined;
  constructor(readonly state: ProviderManagerState, private style: ProviderStyle,
    private rows: () => number = () => 30, private options: ProviderScreenOptions = {}) {
    this.selected = Math.max(0, providerModes.indexOf(state.target.mode ?? "auto"));
    this.navigation = new ProviderNavigation(options.page);
  }
  invalidate(): void { this.editor?.invalidate(); }
  dispose(): void { this.disposed = true; this.state.dispose(); }
  get page(): ProviderPage { return this.navigation.page; }
  get selectedMode(): ProviderMode { return this.page === "overview" ? providerModes[this.selected] : this.page; }
  private get quotaAvailable(): boolean { return this.page === "anysearch"; }
  private switchPage(direction: -1 | 1): void {
    const focused = resolveChoice(this.state.snapshot, { kind: "override", mode: this.selectedMode });
    this.navigation.tab(this.selectedMode === "auto" ? focused.provider?.id : this.selectedMode, direction);
    this.scroll = 0;
  }
  private editLimit(field: "dailyRequests" | "qps"): void {
    this.editing = field;
    this.editor = new Input({ prompt: field === "dailyRequests" ? "Daily budget: " : "QPS / Key: " });
    this.editor.setValue(String(this.state.draftLimits[field]));
    this.editor.focused = this.hasFocus;
    this.state.notice = "Edit the budget. Enter stages it; Esc cancels this field.";
    this.state.noticeTone = "muted";
  }
  private async applyChanges(): Promise<void> {
    if (this.disposed || this.state.applying) return;
    const pending = this.state.apply();
    this.onChange();
    const outcome = await pending;
    if (this.disposed) return;
    if (outcome) this.onApplied(outcome);
    this.onChange();
  }
  handleInput(data: string): void {
    if (this.disposed || this.state.applying) return;
    if (this.editor && this.editing) {
      if (matchesKey(data, "ctrl+c")) { this.onClose(); return; }
      if (matchesKey(data, "escape")) {
        this.editor = undefined; this.editing = undefined;
        this.state.notice = "Field edit cancelled; staged choices are retained."; this.state.noticeTone = "muted";
      } else if (matchesKey(data, "enter") || matchesKey(data, "tab") || matchesKey(data, "shift+tab") || matchesKey(data, "ctrl+s")) {
        if (this.state.setCustomLimit(this.editing, this.editor.getValue())) {
          this.editor = undefined; this.editing = undefined;
          if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) this.switchPage(matchesKey(data, "shift+tab") ? -1 : 1);
          if (matchesKey(data, "ctrl+s")) { void this.applyChanges(); return; }
        }
      } else this.editor.handleInput(data);
      this.onChange(); return;
    }
    if (matchesKey(data, "ctrl+c")) { this.onClose(); return; }
    if (matchesKey(data, "escape")) {
      if (this.navigation.back()) this.onChange(); else this.onClose();
      return;
    }
    if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      this.switchPage(matchesKey(data, "shift+tab") ? -1 : 1); this.onChange(); return;
    }
    if (matchesKey(data, "ctrl+s")) { void this.applyChanges(); return; }
    if (matchesKey(data, "f5")) {
      const refresh = this.state.refresh(); this.onChange();
      void refresh.then(() => { if (!this.disposed) { this.scroll = 0; this.onChange(); } }); return;
    }
    if (this.page !== "overview" && (matchesKey(data, "pageDown") || matchesKey(data, "pageUp"))) {
      this.scroll = Math.max(0, this.scroll + (matchesKey(data, "pageDown") ? 8 : -8)); this.onChange(); return;
    }
    if (matchesKey(data, "ctrl+r")) this.state.useDefault();
    else if (this.quotaAvailable && data.toLowerCase() === "t") this.state.cycleTier();
    else if (this.quotaAvailable && data.toLowerCase() === "d") this.editLimit("dailyRequests");
    else if (this.quotaAvailable && data.toLowerCase() === "q") this.editLimit("qps");
    else if (matchesKey(data, "up")) {
      if (this.page === "overview") this.selected = Math.max(0, this.selected - 1); else { this.navigation.moveField(-1); this.scroll = 0; }
    } else if (matchesKey(data, "down")) {
      if (this.page === "overview") this.selected = Math.min(providerModes.length - 1, this.selected + 1); else { this.navigation.moveField(1); this.scroll = 0; }
    } else if (matchesKey(data, "home") || matchesKey(data, "pageUp")) {
      if (this.page === "overview") this.selected = 0; else this.navigation.moveField(-3);
    } else if (matchesKey(data, "end") || matchesKey(data, "pageDown")) {
      if (this.page === "overview") this.selected = providerModes.length - 1; else this.navigation.moveField(3);
    } else if (matchesKey(data, "enter") && this.page === "anysearch") {
      if (this.navigation.field === 0) this.state.cycleTier();
      else this.editLimit(this.navigation.field === 1 ? "dailyRequests" : "qps");
    } else if (matchesKey(data, "enter") || matchesKey(data, "space")) this.state.choose(this.selectedMode);
    else if (this.onScene && (matchesKey(data, "left") || matchesKey(data, "right"))) {
      this.onScene(matchesKey(data, "left") ? -1 : 1); return;
    } else return;
    this.onChange();
  }
  private tabs(width: number): string {
    return (["overview", "deepseek", "anysearch"] as const).map(page => {
      const label = page === "overview" ? width < 42 ? "Main" : "Overview" : width < 42 ? page === "deepseek" ? "DS" : "Any" : modeLabel(page);
      const pending = page === "overview" ? this.state.modeDirty : page === "anysearch" && this.state.limitsDirty;
      const text = label + (pending ? "*" : "");
      return page === this.page ? this.style.focus(this.style.accent(text)) : pending ? this.style.tone(text, "warning") : this.style.dim(text);
    }).join("   ");
  }
  private configurationLines(width: number): string[] {
    const provider = this.state.snapshot.providers.find(item => item.id === this.page);
    if (!provider) return [this.style.tone("Provider configuration unavailable", "error")];
    const labelWidth = width >= 70 ? 20 : width >= 42 ? 15 : 8;
    const row = (label: string, value: string, field?: number, dirty = false) => {
      const focused = field !== undefined && this.navigation.field === field;
      let text = value + (dirty ? "*" : "");
      if (dirty) text = this.style.tone(text, "warning");
      if (focused) text = this.style.focus(this.style.accent(text));
      return `${focused ? this.style.accent("→") : " "}  ${cell(label, labelWidth)} ${text}`;
    };
    const lines = [this.style.muted(`${provider.label} configuration · ${provider.configuration}`), "",
      this.style.dim("   " + cell("Setting", labelWidth) + " Value")];
    if (this.page === "anysearch") {
      const limits = this.state.draftLimits, saved = this.state.snapshot.anysearchLimits;
      lines.push(row("Tier", limits.tier[0].toUpperCase() + limits.tier.slice(1), 0, limits.tier !== saved.tier),
        row(width < 42 ? "Daily" : "Daily budget", `${limits.dailyRequests.toLocaleString("en-US")}/day`, 1, limits.dailyRequests !== saved.dailyRequests),
        row(width < 42 ? "QPS/key" : "QPS per Key", String(limits.qps), 2, limits.qps !== saved.qps), "");
    }
    lines.push(row(width < 42 ? "Config" : "Configuration file", provider.configurationFile ?? "demo fixture"),
      row(width < 42 ? "Auth" : "Auth source", provider.credentialSource),
      row(width < 42 ? "Ref" : "Auth reference", provider.authReference ?? "—"),
      row(width < 42 ? "File" : "Auth file", provider.authFile ?? "demo fixture"),
      row(width < 42 ? "Key" : "Credential", provider.configuration === "configured" ? "Configured locally · not verified remotely" : provider.configuration),
      row(width < 42 ? "Base" : "Base URL", provider.baseUrl ?? provider.endpointLabel),
      row(width < 42 ? "Search" : "Search URL", provider.searchUrl ?? "—"),
      row(width < 42 ? "Fetch" : this.page === "anysearch" ? "Extract URL" : "Fetch URL", provider.fetchUrl ?? "—"),
      row(width < 42 ? "Tools" : "Capabilities", provider.capabilities));
    const price = this.page === "anysearch" && this.state.draftLimits.tier === "free" ? "Free within allowance" : provider.priceCny === null ? "unknown" : `¥${provider.priceCny.toFixed(3)}/call`;
    lines.push(row("Price", price));
    if (provider.issue) lines.push(this.style.tone(provider.issue, "error"));
    lines.push("", this.style.dim("Endpoint and credentials are file-managed (read-only)."));
    if (this.page === "anysearch") lines.push(this.style.dim("Plan is a declared budget; QPS scheduling is not enabled."));
    return lines;
  }
  render(width: number): string[] {
    const w = Math.max(1, Math.floor(width)), height = Math.max(1, Math.floor(this.rows()));
    const badge = w < 42 && this.options.badge?.includes("DEMO") ? "DEMO" : this.options.badge ?? "Global";
    const badgeWidth = Math.min(visibleWidth(badge), Math.max(0, w - 16));
    const header = cell(w < 42 ? "Providers" : "Web Search Providers", badgeWidth ? w - badgeWidth - 1 : w) + (badgeWidth ? " " + this.style.dim(cell(badge, badgeWidth)) : "");
    const showConfig = w >= 54, showCaps = w >= 88;
    const modeWidth = Math.min(21, Math.max(1, w - 13));
    const choiceWidth = 8, configWidth = 18;
    const table = [this.style.dim("   " + cell("Mode", modeWidth) + " " + cell("Choice", choiceWidth) +
      (showConfig ? " " + cell("Configuration", configWidth) : "") + (showCaps ? " Capabilities" : ""))];
    for (const [i, mode] of providerModes.entries()) {
      const resolved = resolveChoice(this.state.snapshot, { kind: "override", mode });
      const isDraft = this.state.target.mode === mode;
      const marked = `${isDraft ? "●" : "○"}${isDraft && this.state.modeDirty ? "*" : ""}`;
      let choice = isDraft ? this.style.tone(marked, this.state.modeDirty ? "warning" : "success") : this.style.dim(marked);
      if (i === this.selected) choice = this.style.focus(choice);
      const labelText = `${i === this.selected ? "→" : " "}  ${cell(modeLabel(mode), modeWidth)}`;
      const label = i === this.selected ? this.style.accent(labelText) : labelText;
      const status = mode === "auto" ? resolved.ready ? "Ready" : "Unavailable" : resolved.provider?.configuration === "configured" ? "Configured" : resolved.provider?.configuration === "invalid" ? "Invalid" : "Missing key";
      const config = this.style.tone(status, resolved.ready ? "muted" : "error");
      table.push(label + " " + cell(choice, choiceWidth) + (showConfig ? " " + cell(config, configWidth) : "") +
        (showCaps ? " " + this.style.dim(mode === "auto" ? "DeepSeek → AnySearch" : resolved.provider?.capabilities ?? "—") : ""));
    }
    const snapshot = this.state.snapshot, target = this.state.target;
    const active = `${modeLabel(snapshot.active.mode)}${snapshot.active.mode === "auto" ? ` → ${modeLabel(snapshot.active.provider)}` : ""}`;
    const targetLabel = `${modeLabel(target.mode)}${target.mode === "auto" && target.provider ? ` → ${target.provider.label}` : ""}`;
    const source = this.state.draft.kind === "default" ? "default" : w < 42 ? "set" : "explicit";
    const after = this.style.tone(`${w < 42 ? "Next" : "After Apply"}: ${targetLabel} · ${source}${target.ready ? "" : " · unavailable"}`, target.ready ? this.state.dirty ? "warning" : "muted" : "error");
    const focused = resolveChoice(snapshot, { kind: "override", mode: this.selectedMode });
    const provider = focused.provider;
    const details = w >= 70 ? [this.style.muted(`Inspect: ${modeLabel(this.selectedMode)} · ${focused.reason}`),
      this.style.dim(`Credentials: ${provider?.credentialSource ?? "none"} · Endpoint: ${provider?.endpointLabel ?? "—"}`)] :
      [this.style.muted(`${modeLabel(this.selectedMode)}: ${focused.ready ? "configured" : provider?.configuration ?? "unavailable"}`),
        this.style.dim(`Key: ${provider?.credentialSource ?? "none"}`),
        this.style.dim(`Host: ${provider?.endpointLabel ?? "—"}`)];
    if (height >= 24) {
      const price = provider?.id === "anysearch" && this.state.draftLimits.tier === "free" ? "Free within allowance" : provider?.priceCny == null ? "unknown" : `¥${provider.priceCny.toFixed(3)}/call`;
      details.push(this.style.dim(`Price: ${price} · ${provider?.capabilities ?? "No configured provider"}`));
      details.push(this.style.dim(`Known ¥${snapshot.knownCostCny.toFixed(3)}${snapshot.unknownCalls ? ` + ${snapshot.unknownCalls} calls with unknown cost` : ""}`));
    }
    const top = [this.style.border(w), header, this.tabs(w)];
    if (this.options.caption && height >= 28) top.push(this.style.dim(this.options.caption));
    top.push("", ...(this.page === "overview" ? [...table, ""] : []), this.style.muted(`${w < 42 ? "Now" : "Current"}: ${active}${snapshot.pendingApply ? " · saved choice not applied" : ""}`));
    if (height >= 24) top.push(this.style.dim(`Saved source: ${snapshot.saved.kind === "default" ? "default Auto" : `explicit (${modeLabel(snapshot.saved.mode)})`}`));
    top.push(after, "");
    const body = (this.page === "overview" ? [this.style.dim(`${w < 42 ? "Local" : "Local process"}: ${snapshot.dailyCalls}/${snapshot.dailyLimit || "off"}${w >= 70 ? " · separate local guardrail" : ""}`), ...details, ""] :
      [...this.configurationLines(w), this.style.dim(`Local process: ${snapshot.dailyCalls}/${snapshot.dailyLimit || "off"} · separate guardrail`)])
      .flatMap(line => wrapTextWithAnsi(line, w));
    const keys = this.page === "overview" ? w >= 90 ?
      ["↑↓ move · Enter/Space select · Tab provider settings", "Ctrl+R default · Ctrl+S apply · F5 refresh · Esc discard"] :
      w >= 42 ? ["↑↓ move · Enter select · Tab settings", "^R default · ^S apply · F5 refresh · Esc"] : ["↑↓ · Enter · Tab config", "^R auto · ^S · F5 · Esc"] :
      w >= 70 ? [this.page === "anysearch" ? "↑↓ field · Enter edit · Space select provider" : "Enter/Space select provider · files are read-only",
        "Tab/Shift+Tab provider · Ctrl+S apply · Esc overview"] : [this.page === "anysearch" ? "↑↓ · Enter edit · Space use" : "Enter/Space use provider", "Tab next · ^S · Esc back"];
    const footer = [
      ...(this.editor ? this.editor.render(w) : []),
      ...(height >= 28 ? [this.style.dim("● choice · * pending · local configuration, not remote verification")] : []),
      ...keys.map(text => this.style.dim(text)),
      ...(this.page !== "overview" ? [this.style.dim(w >= 70 ? "PgUp/PgDn scroll · F5 refresh · endpoint/auth file-managed (read-only)" : "PgUp/PgDn scroll · F5 read")] : []),
      ...(this.quotaAvailable && height >= 24 ? [this.style.dim(w >= 70 ? "T tier · D daily · Q QPS · custom values do not raise service limits" : "t tier · d/day · q/QPS")] : []),
      ...(this.onScene ? [this.style.dim(w >= 42 ? "←→ demo scenes · memory only · no network" : "←→ scenes · memory only")] : []),
    ];
    const noticeLines = wrapTextWithAnsi(this.style.tone(this.state.notice, this.state.noticeTone), w);
    const noticeRoom = Math.max(1, Math.min(3, height - top.length - footer.length - 1));
    const bodyRoom = Math.max(0, height - footer.length - noticeRoom - 1);
    const room = Math.max(0, bodyRoom - top.length);
    this.scroll = Math.min(this.scroll, Math.max(0, body.length - room));
    top.push(...body.slice(this.scroll, this.scroll + room));
    const shownNotice = noticeLines.slice(0, noticeRoom);
    if (noticeLines.length > shownNotice.length && shownNotice.length) {
      shownNotice[shownNotice.length - 1] = truncateToWidth(shownNotice.at(-1)!, Math.max(1, w - 2), "…") + " …";
    }
    return [...top.slice(0, bodyRoom), ...shownNotice.map(line => line + "\x1b[0m"), ...footer, this.style.border(w)]
      .slice(0, height).map(line => truncateToWidth(line, w, "…"));
  }
}
