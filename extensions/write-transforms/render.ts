import { Text } from "@earendil-works/pi-tui";
import { generateDiffString, type createEditToolDefinition, type EditToolInput, type Theme } from "@earendil-works/pi-coding-agent";

/** Normalize display copies only. Native diff generation expects LF source;
 * the actual write and byte-faithful patch continue using the original text. */
export function generateDisplayDiff(before: string, after: string) {
  return generateDiffString(before.replace(/\r\n/g, "\n"), after.replace(/\r\n/g, "\n"));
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
