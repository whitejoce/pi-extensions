/** Pure view navigation. Changing pages never changes provider preferences. */
export const pages = ["overview", "search", "deepseek", "anysearch", "xai"] as const;
export type ProviderPage = string;

export class ProviderNavigation {
  page: ProviderPage;
  field = 0;
  private pageList: string[];

  constructor(page: ProviderPage = "overview", providerIds: readonly string[] = ["deepseek", "anysearch", "xai"]) {
    this.pageList = ["overview", "search", ...providerIds];
    this.page = this.pageList.includes(page) ? page : "overview";
  }

  get allPages(): readonly string[] {
    return this.pageList;
  }

  setProviders(providerIds: readonly string[]): void {
    this.pageList = ["overview", "search", ...providerIds];
    if (!this.pageList.includes(this.page)) this.page = "overview";
  }

  tab(direction: -1 | 1 = 1): void {
    const idx = Math.max(0, this.pageList.indexOf(this.page));
    this.page = this.pageList[(idx + direction + this.pageList.length) % this.pageList.length]!;
  }

  moveField(delta: number, count = 3): void {
    this.field = Math.max(0, Math.min(Math.max(0, count - 1), this.field + delta));
  }
}
