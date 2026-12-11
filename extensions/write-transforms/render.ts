import { Text } from "@earendil-works/pi-tui";
import { generateDiffString, type createEditToolDefinition, type EditToolInput, type Theme } from "@earendil-works/pi-coding-agent";
import type { EditPlan } from "./matcher.js";

/** Normalize display copies only. Native diff generation expects LF source;
 * the actual write and byte-faithful patch continue using the original text. */
export function generateDisplayDiff(before: string, after: string) {
  return generateDiffString(before.replace(/\r\n/g, "\n"), after.replace(/\r\n/g, "\n"));
}

const LOCAL_DIFF_MIN_CHARS = 256 * 1024;
const WINDOW_MARGIN_LINES = 16;

function countNewlines(text: string, start = 0, end = text.length): number {
  let count = 0;
  for (let lf = text.indexOf("\n", start); lf !== -1 && lf < end; lf = text.indexOf("\n", lf + 1)) count++;
  return count;
}

/** Keep Pi's formatting but give its public diff smaller windows on large files. */
export function generatePlannedDisplayDiff(before: string, plan: EditPlan): ReturnType<typeof generateDiffString> {
  const after = plan.content;
  if (Math.max(before.length, after.length) < LOCAL_DIFF_MIN_CHARS) return generateDisplayDiff(before, after);

  const windows: { start: number; end: number; newStart: number; newEnd: number }[] = [];
  let delta = 0;
  for (const span of plan.spans) {
    let start = span.start === 0 ? 0 : before.lastIndexOf("\n", span.start - 1) + 1;
    let end = span.end;
    for (let i = 0; i < WINDOW_MARGIN_LINES && start > 0; i++) {
      start = start === 1 ? 0 : before.lastIndexOf("\n", start - 2) + 1;
    }
    for (let i = 0; i <= WINDOW_MARGIN_LINES && end < before.length; i++) {
      const lf = before.indexOf("\n", end);
      end = lf === -1 ? before.length : lf + 1;
    }
    const newStart = start + delta;
    delta += span.newText.length - (span.end - span.start);
    const newEnd = end + delta;
    const last = windows.at(-1);
    if (last && start <= last.end) {
      last.end = end;
      last.newEnd = newEnd;
    } else {
      windows.push({ start, end, newStart, newEnd });
    }
  }

  const width = String(1 + Math.max(countNewlines(before), countNewlines(after))).length;
  const skipped = " ".repeat(width + 2) + "...";
  const rows: string[] = [];
  const markSkipped = () => { if (rows.at(-1) !== skipped) rows.push(skipped); };
  let firstChangedLine: number | undefined;
  let oldLines = 0, newLines = 0, oldCursor = 0, newCursor = 0;
  for (const window of windows) {
    oldLines += countNewlines(before, oldCursor, window.start);
    newLines += countNewlines(after, newCursor, window.newStart);
    const local = generateDisplayDiff(before.slice(window.start, window.end), after.slice(window.newStart, window.newEnd));
    if (local.firstChangedLine !== undefined) {
      firstChangedLine ??= newLines + local.firstChangedLine;
      if (window.start > 0) markSkipped();
      for (const row of local.diff.split("\n")) {
        if (/^ +\.\.\.$/.test(row)) {
          markSkipped();
        } else {
          rows.push(row.replace(/^([+ -]) *(\d+)(?= )/, (_match, sign: string, line: string) =>
            sign + String(Number(line) + (sign === "+" ? newLines : oldLines)).padStart(width, " ")));
        }
      }
      if (window.end < before.length) markSkipped();
    }
    oldCursor = window.start;
    newCursor = window.newStart;
  }
  return { diff: rows.join("\n"), firstChangedLine };
}

/** Older saved results may still contain CRLF diff rows. Clean the display copy
 * before native coloring, never mutate persisted details or use the script renderer. */
export function normalizedEditResult(native: ReturnType<typeof createEditToolDefinition>["renderResult"]): typeof native {
  if (!native) return undefined;
  return (result, options, theme, context) => {
    const details = result.details;
    if (!details || typeof details.diff !== "string") return native(result, options, theme, context);
    const normalized = details.diff.replace(/\r(?=\n|$)/g, "");
    return native(normalized === details.diff ? result : {
      ...result, details: { ...details, diff: normalized },
    }, options, theme, context);
  };
}

/** Native result renderer renders the verified diff; no old-matcher preview is started. */
export function renderEditCall(args: EditToolInput, theme: Theme): Text {
  const path = typeof args?.path === "string" ? args.path.replace(/[\u0000-\u001f\u007f]/g, "") : "";
  const count = Array.isArray(args?.edits) ? args.edits.length : 0;
  return new Text(theme.fg("toolTitle", theme.bold("edit")) + " " + path +
    (count ? " · " + count + " block(s)" : ""), 0, 0);
}
