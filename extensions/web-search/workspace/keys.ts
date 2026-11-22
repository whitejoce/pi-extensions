/** Public Pi keybindings drive both matching and labels; no keybinding files are read. */
import { getKeybindings, matchesKey, type KeybindingsManager } from "@earendil-works/pi-tui";
const bindings = {
  up: "tui.select.up", down: "tui.select.down", pageUp: "tui.select.pageUp", pageDown: "tui.select.pageDown",
  confirm: "tui.select.confirm", cancel: "tui.select.cancel", submit: "tui.input.submit",
} as const;
export type ManagerKeyAction = keyof typeof bindings;
const names: Record<string, string> = { escape: "Esc", enter: "Enter", up: "↑", down: "↓", pageUp: "PgUp", pageDown: "PgDn", tab: "Tab", space: "Space" };
function labelKey(key: string): string {
  return key.split("+").map(part => names[part] ?? (part === "ctrl" ? "Ctrl" : part === "alt" ? "Alt" : part === "shift" ? "Shift" : part.toUpperCase())).join("+");
}
export class ManagerKeys {
  constructor(private manager: KeybindingsManager = getKeybindings()) {}
  matches(data: string, action: ManagerKeyAction): boolean {
    return (action === "cancel" && matchesKey(data, "escape")) || this.manager.matches(data, bindings[action]);
  }
  label(action: ManagerKeyAction): string { return this.manager.getKeys(bindings[action]).map(labelKey).join("/"); }
  cancelLabel(): string { return `${this.editCancelLabel()}/q`; }
  editCancelLabel(): string {
    const extra = this.manager.getKeys(bindings.cancel).filter(key => !["escape", "ctrl+c", "q"].includes(key));
    return ["Esc", ...extra.map(labelKey)].join("/");
  }
  movementLabel(): string { return [this.label("up"), this.label("down")].filter(Boolean).join("/"); }
}
