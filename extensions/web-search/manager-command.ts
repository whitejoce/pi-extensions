import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { ProviderManagerState, type ProviderManagerBackend } from "./manager/state.js";
import { ProviderManagerScreen } from "./manager/screen.js";
import { ProviderStyle } from "./manager/ui.js";
import { ProviderManagerState as WorkspaceState, type ProviderManagerBackend as WorkspaceBackend } from "./workspace/state.js";
import { ProviderManagerScreen as WorkspaceScreen } from "./workspace/screen.js";
import { ProviderStyle as WorkspaceStyle } from "./workspace/style.js";
import { ManagerKeys } from "./workspace/keys.js";
import type { SearchSession } from "./workspace/search-state.js";
import type { ProviderPage } from "./workspace/navigation.js";

export async function showWorkspace(ctx: ExtensionCommandContext, backend: WorkspaceBackend, search: SearchSession, signal: AbortSignal, page: ProviderPage = "overview"): Promise<void> {
  await ctx.waitForIdle(); if (signal.aborted) return;
  search.setStaged(true);
  const state = new WorkspaceState(await backend.open(), backend);
  if (signal.aborted) { state.dispose(); return; }
  await ctx.ui.custom<void>((tui, theme, keys, done) => {
    const screen = new WorkspaceScreen(state, new WorkspaceStyle(theme), () => tui.terminal.rows, { page, search, keys: new ManagerKeys(keys) });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", close);
      search.flushQueuedNotes();
      screen.dispose();
      done();
    };
    screen.onChange = () => { if (!closed) tui.requestRender(); };
    screen.onClose = close;
    signal.addEventListener("abort", close, { once: true }); if (signal.aborted) close();
    return screen;
  });
}

/** Native Pi command adapter; the screen is identical to the standalone demo. */
export async function showProviderManager(ctx: ExtensionCommandContext, backend: ProviderManagerBackend, signal: AbortSignal): Promise<void> {
  await ctx.waitForIdle();
  if (signal.aborted) return;
  const state = new ProviderManagerState(await backend.open(), backend);
  if (signal.aborted) { state.dispose(); return; }
  await ctx.ui.custom<void>((tui, theme, _keys, done) => {
    const screen = new ProviderManagerScreen(state, new ProviderStyle(theme), () => tui.terminal.rows);
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", close);
      screen.dispose();
      done();
    };
    screen.onChange = () => { if (!closed) tui.requestRender(); };
    screen.onClose = close;
    screen.onApplied = outcome => { if (outcome === "applied") close(); };
    signal.addEventListener("abort", close, { once: true });
    if (signal.aborted) close();
    return screen;
  });
}
