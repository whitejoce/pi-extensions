import { stripTerminalSequences, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { providerLabel, type RoutingPolicy } from "../routing.js";
import type { SearchSession } from "./search-state.js";
import type { ProviderInfo } from "./state.js";
import type { ProviderStyle } from "./style.js";

const clean = (s: string) => stripTerminalSequences(s).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");

export function searchLines(
  search: SearchSession,
  policy: RoutingPolicy,
  providers: ProviderInfo[],
  style: ProviderStyle,
  width = 100,
): string[] {
  if (search.contextIndex !== undefined) {
    const note = search.notes[search.contextIndex];
    if (!note) return [style.dim("No queued context.")];
    return [
      style.muted(`Queued Agent context · ${search.contextIndex + 1}/${search.notes.length} · ${note.kind}`),
      "",
      ...clean(note.content).split("\n"),
      "",
      style.dim("←→ switch · Del/x remove · X clear all · Backspace back"),
    ];
  }

  if (search.page) {
    const queued = search.notes.some(n => n.kind === "page" && n.content.includes(search.page!.url) && n.id.endsWith(`-${search.page!.offset}`));
    return [
      style.muted(`Page · offset ${search.page.offset} / ${search.page.totalChars} · ${queued ? "● queued for Agent" : "○ Space to queue"}`),
      clean(search.page.title),
      style.dim(clean(search.page.url)),
      "",
      ...clean(search.page.text).split("\n"),
    ];
  }

  const labelW = width >= 60 ? 12 : 10;
  const row = (index: number, name: string, value: string, editable = true) => {
    const text = `${name.padEnd(labelW)} ${clean(value)}`;
    return search.field === index
      ? style.accent("→  ") + style.focus(editable ? style.accent(text) : style.dim(text))
      : "   " + (editable ? style.accent(text) : style.dim(text));
  };

  const rows = search.rowDescriptors(policy, providers);
  const selectedIds = search.selectedProviders(policy, providers);
  const selectedLabel = selectedIds.map(providerLabel).join(" + ") || "unavailable";
  const choice = policy.mode === "fixed" ? "Fixed" : search.providerChoice === "policy" ? "First" : "Manual";
  const lines: string[] = [style.accent("Search")];

  const indentW = Math.max(16, width - 6);
  rows.forEach((r, idx) => {
    if (r.kind === "query") {
      lines.push(row(idx, "Query", search.query || "Enter a query"));
    } else if (r.kind === "provider") {
      lines.push(row(idx, "Provider", `${choice} → ${selectedLabel}`, policy.mode === "auto"));
    } else if (r.kind === "domains") {
      const discovered = search.capabilities.length ? ` (${search.capabilities.length} tags)` : "";
      lines.push(row(idx, "Domains", `${search.domainsInput}${discovered}`));
    } else if (r.kind === "capability") {
      lines.push(row(idx, "Capability", search.tag || "General search (←→ pick)"));
    } else if (r.kind === "param") {
      const val = search.paramValues[r.name!] || (r.required ? "(required)" : `(optional · ${r.description})`);
      lines.push(row(idx, `  .${r.name}`, val));
    } else if (r.kind === "handles") {
      lines.push(row(idx, "Handles", search.xaiHandles || "(any handle)"));
    } else if (r.kind === "window") {
      lines.push(row(idx, "Window", search.xaiWindow));
    } else if (r.kind === "count") {
      const count = search.searchCountOverride ?? 5;
      lines.push(row(idx, "Count", `${count} results`));
    } else if (r.kind === "result") {
      const i = r.index!;
      if (i === 0) {
        const queuedText = search.staged ? `  (● in context: ${search.notes.length})` : "";
        lines.push("", style.muted(`Results · ${search.results.length} · ${clean(search.submittedQuery)}${queuedText}`));
        if (search.xSummary?.summary) {
          for (const sLine of wrapTextWithAnsi(clean(search.xSummary.summary), Math.max(20, width - 3))) {
            lines.push("   " + sLine);
          }
          lines.push("");
        }
      }
      const item = search.results[i]!;
      const inCtx = search.staged ? search.isResultSelected(i) : true;
      const marker = inCtx ? style.tone("●", "success") : style.dim("○");
      const focused = search.field === idx;
      const title = focused ? style.focus(style.accent(clean(item.title))) : clean(item.title);
      lines.push(`${focused ? style.accent("→") : " "}  ${marker} ${i + 1}. ${title}`);
      const prov = search.resultProviders.join(" + ");
      for (const mLine of wrapTextWithAnsi(`${prov} · ${clean(item.url)}`, indentW)) {
        lines.push(style.dim(`      ${mLine}`));
      }
      for (const sLine of wrapTextWithAnsi(clean(item.summary), indentW)) {
        lines.push(style.dim(`      ${sLine}`));
      }
    }
  });

  if (!search.results.length) {
    lines.push("", style.dim("   No results · Enter on Query to search"));
  }
  return lines;
}

export function capabilityLines(search: SearchSession, selected: number, style: ProviderStyle): string[] {
  const scope = search.discoveredFor || search.domainsInput || "code, finance";
  return [
    style.accent(`AnySearch capabilities · ${scope}`),
    style.dim("Enter uses capability in Search · Backspace/C closes"),
    "",
    ...search.capabilities.flatMap((c, index) => [
      selected === index ? style.accent("→  ") + style.focus(style.accent(clean(c.tag))) : "   " + style.accent(clean(c.tag)),
      style.dim(`   ${clean(c.description)}`),
      ...Object.entries(c.params)
        .sort((a, b) => a[1].sort_order - b[1].sort_order)
        .map(([name, p]) => style.dim(`   ${name} · ${p.required ? "required" : "optional"} · ${clean(p.description)}`)),
      "",
    ]),
    ...(!search.capabilities.length
      ? [style.dim(search.busy ? "Loading…" : "No capabilities loaded. Press C to refresh or edit Domains in Search.")]
      : []),
    style.dim("Discovery does not consume search allowance · separate one-hour cache"),
  ];
}
