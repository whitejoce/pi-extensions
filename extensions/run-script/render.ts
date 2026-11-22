import { highlightCode, keyHint, truncateHead, type KeybindingHints, type Theme } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import type { RunScriptDetails, ShellKind } from "./result.js";
import { ScriptOutput } from "./output.js";

export type ScriptTheme = Pick<Theme, "fg" | "bold">;
interface Args { shell?: ShellKind; script?: string; path?: string }
interface Context { args?: Args; expanded?: boolean; keyHint?: KeybindingHints["keyHint"] }
interface Result {
  content: Array<{ type: string; text?: string }>;
  details?: RunScriptDetails;
  isError?: boolean;
}

/** Store a bounded copy of the exact captured source for path calls and restored sessions. */
export function sourcePreview(source: string) {
  const text = source.replace(/^\uFEFF/, "");
  const endings = /\r\n|\r|\n/g;
  let head = text;
  let lineTruncated = false;
  // Count logical display lines without converting the captured CRLF/CR bytes.
  for (let line = 0; line < 120; line++) {
    const ending = endings.exec(text);
    if (!ending) break;
    if (line === 119 && ending.index + ending[0].length < text.length) {
      head = text.slice(0, ending.index);
      lineTruncated = true;
    }
  }
  const preview = truncateHead(head, { maxLines: 120, maxBytes: 20 * 1024 });
  return { scriptSource: preview.content, scriptSourceTruncated: lineTruncated || preview.truncated };
}

export function scriptStatus(details: RunScriptDetails | undefined, partial = false): string {
  if (partial) return "running...";
  if (!details) return "run-script failed";
  if (!details.checkPassed) return details.phase === "blocked" ? "blocked — not executed" : "syntax check failed — not executed";
  const status = details.timedOut ? "timeout" : `exit ${details.exitCode ?? "?"}`;
  return status + (details.durationMs !== undefined ? ` · ${(details.durationMs / 1000).toFixed(1)}s` : "") +
    (details.truncation?.truncated ? " (truncated)" : details.logWarning ? " (log warning)" : "");
}

export function renderScriptCall(args: Args, theme: ScriptTheme, context?: Context): Component {
  const source = args.script ?? args.path ?? "";
  const first = source.split(/\r\n|\r|\n/).map(line => line.trim()).find(line => line && !line.startsWith("#"));
  return new Text(theme.fg("toolTitle", theme.bold("run-script ")) + theme.fg("accent", `(${args.shell ?? "powershell"})`) +
    (args.script !== undefined || context?.expanded ? "" : " " + theme.fg("dim", truncateToWidth(first ?? "(empty)", 60, "…"))), 0, 0);
}

/** Legacy results have no display fields; use their output section without rereading files. */
function retainedOutput(result: Result): string {
  if (result.details?.displayOutput !== undefined) return result.details.displayOutput;
  const text = result.content.filter(part => part.type === "text").map(part => part.text ?? "").join("\n");
  const marker = /(?:^|\n)--- output ---\r?\n/.exec(text);
  if (!marker) return text;
  const buffer = new ScriptOutput();
  buffer.append(text.slice(marker.index + marker[0].length));
  return buffer.text;
}

export function renderScriptResult(result: Result, options: { expanded?: boolean; isPartial?: boolean },
  theme: ScriptTheme, context?: Context): Component {
  const details = result.details;
  const partial = !!options.isPartial;
  const failed = result.isError || details?.timedOut || (details?.checkPassed && details.exitCode !== undefined && details.exitCode !== 0);
  const color = partial ? "warning" : !details?.checkPassed || failed ? "error" :
    details.logWarning || details.truncation?.truncated || details.execution?.warning ? "warning" : "success";
  const status = theme.fg(color, scriptStatus(details, partial));
  const output = retainedOutput(result).trimEnd();
  const notices = details?.notices ?? [];
  const args = context?.args;
  // Production receives the host's bindings; standalone previews use their own Pi instance.
  const expandHint = () => context?.keyHint
    ? context.keyHint("app.tools.expand", "to expand") : keyHint("app.tools.expand", "to expand");
  const source = details?.scriptSource !== undefined
    ? { scriptSource: details.scriptSource, scriptSourceTruncated: details.scriptSourceTruncated }
    : args?.script !== undefined ? sourcePreview(args.script) : undefined;
  let code: string[] | undefined;
  if (source) {
    const formatted = source.scriptSource.replace(/\r\n?/g, "\n").replace(/\t/g, "   ");
    try { code = highlightCode(formatted, details?.shell ?? args?.shell ?? "powershell"); }
    catch { code = formatted.split("\n"); }
  }
  return {
    invalidate() {},
    render(width: number): string[] {
      const lines: string[] = [];
      const text = (value: string) => new Text(value, 0, 0).render(width);
      {
        if (code) {
          lines.push(...text(theme.fg("dim", args?.path ? `Script: ${details?.scriptPath ?? args.path}` : "Script")));
          const digits = String(code.length).length;
          const codeWidth = Math.max(1, width - digits - 3);
          const codeLines: string[] = [];
          code.forEach((line, index) => {
            const wrapped = wrapTextWithAnsi(line, codeWidth);
            (wrapped.length ? wrapped : [""]).forEach((segment, continuation) => {
              const number = continuation ? " ".repeat(digits) : String(index + 1).padStart(digits);
              codeLines.push(truncateToWidth(theme.fg("dim", `${number} │ `) + segment, width, ""));
            });
          });
          const shown = options.expanded ? codeLines : codeLines.slice(0, 6);
          lines.push(...shown);
          if (shown.length < codeLines.length) lines.push(...text(theme.fg("dim", `... (${codeLines.length - shown.length} more lines, ${expandHint()})`)));
          if (source?.scriptSourceTruncated) lines.push(...text(theme.fg("dim", `Script preview truncated. Full script: ${details?.scriptPath ?? args?.path ?? "original call arguments"}`)));
        } else if (args?.path) lines.push(...text(theme.fg("dim", `Script: ${args.path} (source not captured)`)));
        if (code || args?.path) lines.push("");
      }
      lines.push(...text(status));
      if (output) {
        const outputLines = text(theme.fg("toolOutput", output));
        if (options.expanded || outputLines.length <= 8) lines.push(...outputLines);
        else {
          // Preserve the beginning and final outcome, including completed progress.
          lines.push(...outputLines.slice(0, 2));
          lines.push(...text(theme.fg("dim", `... (${outputLines.length - 8} more lines, ${expandHint()})`)));
          lines.push(...outputLines.slice(-6));
        }
      }
      for (const notice of notices) lines.push(...text(theme.fg("warning", notice)));
      return lines;
    },
  };
}
