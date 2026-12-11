export interface EditBlock { oldText: string; newText: string }
export interface MatchSpan { start: number; end: number; newText: string }
export interface EditPlan { content: string; spans: MatchSpan[]; usedWhitespaceMatch: boolean }
interface View { text: string; starts: number[]; ends: number[] }

/** Map retained code units and newline tokens back to their original spans. */
function makeView(source: string): View {
  let text = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let start = 0;
  while (start < source.length) {
    const lf = source.indexOf("\n", start);
    const end = lf < 0 ? source.length : lf;
    const bodyEnd = lf >= 0 && end > start && source[end - 1] === "\r" ? end - 1 : end;
    let keptEnd = bodyEnd;
    while (keptEnd > start && (source[keptEnd - 1] === " " || source[keptEnd - 1] === "\t")) keptEnd--;
    for (let index = start; index < keptEnd; index++) {
      text += source[index];
      starts.push(index);
      ends.push(index + 1);
    }
    if (lf >= 0) {
      text += "\n";
      starts.push(bodyEnd);
      ends.push(lf + 1);
    }
    start = lf < 0 ? source.length : lf + 1;
  }
  return { text, starts, ends };
}

const MAX_REPORTED_MATCHES = 5;
const LINE_ENDING_SAMPLE_CHARS = 4096;
const MAX_CLOSEST_SOURCE_LINES = 4000;
const MAX_CLOSEST_NEEDLE_LINES = 60;
const MAX_CLOSEST_LINE_CHARS = 240;
const MIN_CLOSEST_SIMILARITY = 0.45;

/** Detect dominant line ending using majority vote over the first 4096 chars (ties fall back to first newline). */
export function detectLineEnding(source: string): "\r\n" | "\n" {
  const sample = source.slice(0, LINE_ENDING_SAMPLE_CHARS);
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < sample.length; i++) {
    if (sample.charCodeAt(i) === 10) {
      if (i > 0 && sample.charCodeAt(i - 1) === 13) crlf++;
      else lf++;
    }
  }
  if (crlf > lf) return "\r\n";
  if (lf > crlf) return "\n";
  return source.match(/\r?\n/)?.[0] === "\r\n" ? "\r\n" : "\n";
}

function lineNumberAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function linePreviewAt(source: string, index: number): string {
  const start = source.lastIndexOf("\n", Math.max(0, index - 1)) + 1;
  const end = source.indexOf("\n", index);
  const raw = source.slice(start, end < 0 ? source.length : end).replace(/\r$/, "").trim();
  return raw.length > 80 ? raw.slice(0, 79) + "…" : raw;
}

function formatAmbiguousError(block: number, path: string, source: string, sourceOffsets: number[]): Error {
  const hasMore = sourceOffsets.length > MAX_REPORTED_MATCHES;
  const shown = sourceOffsets.slice(0, MAX_REPORTED_MATCHES);
  const countLabel = hasMore ? `more than ${MAX_REPORTED_MATCHES} times` : `${shown.length} times`;
  const lines = shown.map(offset => lineNumberAt(source, offset));
  const previews = shown.map((offset, i) => `  L${lines[i]}: ${linePreviewAt(source, offset)}`).join("\n");
  return new Error(
    `Ambiguous edit block ${block} in ${path}: oldText matches ${countLabel} (lines ${lines.join(", ")}${hasMore ? ", …" : ""}). ` +
    `Read more context and provide a unique oldText.\n${previews}`,
  );
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev; prev = curr; curr = tmp;
  }
  return prev[b.length];
}

function lineSimilarity(a: string, b: string): number {
  const left = a.length > MAX_CLOSEST_LINE_CHARS ? a.slice(0, MAX_CLOSEST_LINE_CHARS) : a;
  const right = b.length > MAX_CLOSEST_LINE_CHARS ? b.slice(0, MAX_CLOSEST_LINE_CHARS) : b;
  const maxLen = Math.max(left.length, right.length);
  if (maxLen === 0) return 1;
  // Length difference alone gives an upper bound on similarity.
  if (1 - Math.abs(left.length - right.length) / maxLen < 0.25) return 0;
  return 1 - levenshteinDistance(left, right) / maxLen;
}

function closestMatchDiagnostic(source: string, oldText: string): string {
  const sourceLines = source.split("\n").map(line => line.replace(/\r$/, ""));
  const needleLines = oldText.split("\n").map(line => line.replace(/\r$/, ""));
  if (!sourceLines.length || !needleLines.length ||
      sourceLines.length > MAX_CLOSEST_SOURCE_LINES || needleLines.length > MAX_CLOSEST_NEEDLE_LINES) {
    return "";
  }
  const windowSize = Math.min(needleLines.length, sourceLines.length);
  const maxStart = sourceLines.length - windowSize;
  let bestScore = 0;
  let bestStart = -1;
  for (let start = 0; start <= maxStart; start++) {
    let sum = 0;
    let remaining = windowSize;
    for (let offset = 0; offset < windowSize; offset++) {
      sum += lineSimilarity(sourceLines[start + offset], needleLines[offset]);
      remaining--;
      // Prune early when even perfect remaining lines cannot beat the best score.
      if ((sum + remaining) / needleLines.length <= bestScore) break;
    }
    const score = sum / needleLines.length;
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }
  if (bestStart < 0 || bestScore < MIN_CLOSEST_SIMILARITY) return "";
  const diffLines: string[] = [];
  const clip = (s: string) => s.length > 100 ? s.slice(0, 99) + "…" : s;
  for (let i = 0; i < windowSize && diffLines.length < 12; i++) {
    const actual = sourceLines[bestStart + i];
    const expected = needleLines[i];
    const lineNo = bestStart + i + 1;
    if (actual === expected) {
      diffLines.push(`  L${lineNo}: ${clip(actual)}`);
    } else {
      diffLines.push(`- L${lineNo} (expected): ${clip(expected)}`);
      if (diffLines.length < 12) diffLines.push(`+ L${lineNo} (actual):   ${clip(actual)}`);
    }
  }
  return `\nClosest match at line ${bestStart + 1} (${Math.round(bestScore * 100)}% similar):\n${diffLines.join("\n")}`;
}

function occurrences(text: string, needle: string, accepts: (index: number) => boolean = () => true): number[] {
  const found: number[] = [];
  const limit = MAX_REPORTED_MATCHES + 1;
  for (let offset = 0; offset <= text.length - needle.length;) {
    const index = text.indexOf(needle, offset);
    if (index < 0) break;
    if (accepts(index)) found.push(index);
    if (found.length === limit) break;
    offset = index + 1;
  }
  return found;
}

function findSpan(source: string, view: View, needle: string, block: number, path: string): MatchSpan | undefined {
  if (!needle) return undefined;
  const matches = occurrences(view.text, needle);
  if (matches.length > 1) {
    throw formatAmbiguousError(block, path, source, matches.map(offset => view.starts[offset]));
  }
  if (!matches.length) return undefined;
  const offset = matches[0];
  return { start: view.starts[offset], end: view.ends[offset + needle.length - 1], newText: "" };
}

function exactSpan(source: string, needle: string, block: number, path: string): MatchSpan | undefined {
  // LF at the start of oldText must not split an existing CRLF token.
  const matches = occurrences(source, needle, index => !(source[index] === "\n" && source[index - 1] === "\r"));
  if (matches.length > 1) {
    throw formatAmbiguousError(block, path, source, matches);
  }
  return matches.length ? { start: matches[0], end: matches[0] + needle.length, newText: "" } : undefined;
}

/** Matching and application are pure; no filesystem, session, or UI dependencies. */
export function planEdits(source: string, edits: readonly EditBlock[], path: string): EditPlan {
  if (!Array.isArray(edits) || edits.length === 0) throw new Error("edits must contain at least one edit block.");
  let fuzzy: View | undefined;
  const ending = detectLineEnding(source);
  let usedWhitespaceMatch = false;
  const spans = edits.map((edit, index) => {
    if (!edit || typeof edit.oldText !== "string" || typeof edit.newText !== "string" || !edit.oldText.length) {
      throw new Error("Each edit requires a non-empty oldText and a string newText.");
    }
    let span = exactSpan(source, edit.oldText, index + 1, path);
    if (!span) {
      fuzzy ??= makeView(source);
      span = findSpan(source, fuzzy, makeView(edit.oldText).text, index + 1, path);
      if (span && /^[ \t]+\r?\n/.test(edit.oldText)) {
        while (source[span.start - 1] === " " || source[span.start - 1] === "\t") span.start--;
      }
      // If oldText explicitly includes its final line's trailing whitespace,
      // that whitespace belongs to the replaced span even when it differs.
      if (span && /[ \t]$/.test(edit.oldText)) {
        while (source[span.end] === " " || source[span.end] === "\t") span.end++;
        if (span.end < source.length && source[span.end] !== "\n" && source.slice(span.end, span.end + 2) !== "\r\n") span = undefined;
      }
      usedWhitespaceMatch ||= span !== undefined;
    }
    if (!span) {
      throw new Error("No match for edit block " + (index + 1) + " in " + path +
        ". Read the relevant content and copy an accurate, unique oldText. Only line endings and trailing spaces/tabs are tolerated." +
        closestMatchDiagnostic(source, edit.oldText));
    }
    span.newText = edit.newText.replace(/\r\n/g, "\n").replace(/\n/g, ending);
    if (source.slice(span.start, span.end) === span.newText) {
      throw new Error("No changes in edit block " + (index + 1) + " for " + path + ". Supply a content-changing edit.");
    }
    return span;
  }).sort((a, b) => a.start - b.start);
  for (let index = 1; index < spans.length; index++) {
    if (spans[index].start < spans[index - 1].end) {
      throw new Error("Overlapping edit blocks in " + path + ". Merge overlapping or nested changes into one block.");
    }
  }
  let content = source;
  for (let index = spans.length - 1; index >= 0; index--) {
    const span = spans[index];
    content = content.slice(0, span.start) + span.newText + content.slice(span.end);
  }
  return { content, spans, usedWhitespaceMatch };
}
