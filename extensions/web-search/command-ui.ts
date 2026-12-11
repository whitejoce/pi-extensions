import { decodePrintableKey, matchesKey } from "@earendil-works/pi-tui";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { withCommandLoader } from "../shared/command-loader.js";

/** Pi owns the loader and focus; keep it open until cancellation actually settles. */
export async function commandRequest<T>(
  ctx: ExtensionCommandContext, shutdown: AbortSignal, label: string,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const controller = new AbortController();
  const signal = AbortSignal.any([shutdown, controller.signal, ...(ctx.signal ? [ctx.signal] : [])]);
  signal.throwIfAborted();
  if (ctx.mode !== "tui") return request(signal);
  try {
    const result = await withCommandLoader(ctx, label, controller, () => request(signal));
    if (!signal.aborted) return result;
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  if (!shutdown.aborted) ctx.ui.notify("/websearch 已取消", "info");
  return undefined;
}

/** Full-screen results; native key matching also handles enhanced terminal key protocols. */
export async function showOverlay(
  ctx: ExtensionCommandContext, lines: (theme: Theme, width: number) => string[], hint: string,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  await ctx.ui.custom<undefined>((_tui, theme, _kb, done) => {
    let settled = false;
    const close = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", close);
      done(undefined);
    };
    signal.addEventListener("abort", close, { once: true });
    if (signal.aborted) close();
    return {
      render: (width: number) => [...lines(theme, width), "", theme.fg("dim", " " + hint)],
      invalidate() {},
      handleInput(data: string) {
        const printable = decodePrintableKey(data) ?? (data.length === 1 && data.charCodeAt(0) >= 32 ? data : undefined);
        if (matchesKey(data, "escape") || matchesKey(data, "enter") || matchesKey(data, "q") || printable === "q") close();
      },
      dispose() { signal.removeEventListener("abort", close); },
    };
  });
}
