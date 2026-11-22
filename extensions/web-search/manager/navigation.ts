/** Pure view navigation. Changing pages never changes the provider preferences. */
import type { ProviderId } from "./state.js";
export type ProviderPage = "overview" | ProviderId;
export class ProviderNavigation {
  page: ProviderPage;
  field = 0;
  constructor(page: ProviderPage = "overview") { this.page = page; }
  tab(focusedProvider?: ProviderId, direction: -1 | 1 = 1): void {
    if (this.page === "overview") { this.page = focusedProvider ?? "deepseek"; return; }
    const pages = ["deepseek", "anysearch"] as const;
    this.page = pages[(pages.indexOf(this.page) + direction + pages.length) % pages.length];
  }
  back(): boolean {
    if (this.page === "overview") return false;
    this.page = "overview";
    return true;
  }
  moveField(delta: number): void { this.field = Math.max(0, Math.min(2, this.field + delta)); }
}
