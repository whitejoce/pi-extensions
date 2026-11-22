/** DeepSeek returns an additional Markdown escaping layer. Apply it exactly once. */
export function unescapeMd(s: string): string {
  return s.replace(/\\([:#|.`*_()<>[\]!/,;\\-])/g, "$1");
}
