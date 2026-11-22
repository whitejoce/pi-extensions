/** Theme adapter; only a standalone launcher supplies a built-in theme name. */
import { DynamicBorder, getSelectListTheme, getSettingsListTheme, initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { getTerminalColorMode, rgbColor, styleText } from "@earendil-works/pi-tui";
export type ProviderTone = "muted" | "warning" | "error" | "success";
const palette = {
  dark: { warning: rgbColor(205, 168, 98), error: rgbColor(207, 116, 125), success: rgbColor(116, 177, 143) },
  light: { warning: rgbColor(143, 99, 21), error: rgbColor(166, 55, 62), success: rgbColor(48, 119, 77) },
};
export class ProviderStyle {
  private theme?: Theme;
  private appearance: "dark" | "light" = "dark";
  private divider = new DynamicBorder(text => this.theme ? this.theme.fg("borderMuted", text) : this.accent(text));
  constructor(theme: Theme | "dark" | "light") {
    if (typeof theme === "string") { this.appearance = theme; initTheme(theme, false); }
    else this.theme = theme;
  }
  accent(text: string): string { return this.theme ? this.theme.fg("accent", text) : getSelectListTheme().selectedText(text); }
  muted(text: string): string { return this.theme ? this.theme.fg("muted", text) : getSelectListTheme().description(text); }
  dim(text: string): string { return this.theme ? this.theme.fg("dim", text) : getSettingsListTheme().hint(text); }
  tone(text: string, tone: ProviderTone): string {
    if (tone === "muted") return this.muted(text);
    return this.theme ? this.theme.fg(tone, text) : styleText(text, { fg: palette[this.appearance][tone] }, getTerminalColorMode());
  }
  focus(text: string): string {
    return this.theme ? this.theme.style(text, { bold: true, underline: true }) : styleText(text, { bold: true, underline: true }, getTerminalColorMode());
  }
  border(width: number): string { return this.divider.render(width)[0] ?? ""; }
}
