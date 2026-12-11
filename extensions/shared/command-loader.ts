import { BorderedLoader, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

/** Keep Pi's loader open until the operation settles, including after cancellation. */
export async function withCommandLoader<T>(
  ctx: Pick<ExtensionCommandContext, "ui">,
  label: string,
  controller: AbortController,
  request: () => Promise<T>,
): Promise<T> {
  const result = await ctx.ui.custom<{ value: T } | { error: unknown }>((tui, theme, _keys, done) => {
    const loader = new BorderedLoader(tui, theme, label);
    loader.onAbort = () => controller.abort();
    void Promise.resolve().then(request).then(
      value => done({ value }),
      error => done({ error }),
    );
    return loader;
  });
  if ("error" in result) throw result.error;
  return result.value;
}
