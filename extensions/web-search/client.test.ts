import assert from "node:assert/strict";
import webSearch from "../web-search.js";
import { ApiError, LimitError, SearchClient, type SearchResult } from "./client.js";
import { MAX_RESPONSE_BYTES, responseText } from "./response.js";

const row: SearchResult = { title: "Page", url: "https://example.com/a", snippet: "snippet", summary: "summary",
  rerank_score: 1.5, authority: 3, site_name: null, date: null };
const json = (value: unknown) => new Response(JSON.stringify(value));
function clientWith(fetchImpl: typeof fetch, now = Date.now, dailyLimit = 0) {
  return new SearchClient({ apiKey: "test", fetchImpl, now, dailyLimit });
}

// Local calendar days reset the process quota, independent of lifetime totals.
let clock = new Date(2026, 9, 19, 23, 59).getTime();
let calls = 0;
const quota = clientWith((async () => { calls++; return json({ results: [row] }); }) as typeof fetch, () => clock, 1);
await quota.search("one");
assert.equal((await quota.search("one")).cached, true, "free search cache works at the limit");
await assert.rejects(() => quota.search("two"), LimitError);
clock = new Date(2026, 9, 20, 0, 1).getTime();
assert.equal(quota.stats().dailyBilled, 0);
await quota.search("two");
assert.equal(quota.stats().day, "2026-10-20");
assert.equal(quota.stats().billed, 2);
assert.equal(quota.stats().dailyBilled, 1);
assert.equal(calls, 2);

// A pending request reserves the last slot; failure/abort/empty responses release it.
let resolve!: (response: Response) => void;
const concurrent = clientWith((async () => new Promise<Response>(done => { resolve = done; })) as typeof fetch, Date.now, 1);
const pending = concurrent.search("pending");
assert.equal(concurrent.stats().dailyPending, 1);
await assert.rejects(() => concurrent.search("parallel"), LimitError);
resolve(json({ results: [] }));
await pending;
assert.equal(concurrent.stats().dailyPending, 0);
assert.equal(concurrent.stats().dailyBilled, 0);
const next = concurrent.search("retry");
resolve(json({ results: [row] }));
await next;
assert.equal(concurrent.stats().dailyBilled, 1);

// Finishing a request from yesterday must not consume today's quota.
clock = new Date(2026, 9, 19, 23, 59).getTime();
const midnight = clientWith((async () => new Promise<Response>(done => { resolve = done; })) as typeof fetch, () => clock, 1);
const yesterday = midnight.search("yesterday");
clock = new Date(2026, 9, 20).getTime();
assert.equal(midnight.stats().dailyPending, 0);
resolve(json({ results: [row] }));
await yesterday;
assert.equal(midnight.stats().dailyBilled, 0);
assert.equal(midnight.stats().billed, 1);

// Page content is cached once and sliced locally by the tool, including nested callers.
clock = Date.now();
calls = 0;
const page = clientWith((async () => { calls++; return json({ title: "Long page", content: "A".repeat(20_000) + "second page" }); }) as typeof fetch, () => clock, 1);
const tools = new Map<string, any>();
const charges: unknown[] = [];
const events = new Map<string, (...args: any[]) => unknown>();
webSearch({ on: (name: string, handler: any) => events.set(name, handler), registerTool: (tool: any) => tools.set(tool.name, tool),
  registerCommand() {}, appendEntry: (_type: string, data: unknown) => charges.push(data) } as any, page);
const fetchTool = tools.get("web_fetch");
await fetchTool.execute("first", { url: row.url }, undefined, undefined, {});
const second = await fetchTool.execute("next", { url: row.url, offset: 20_000 }, undefined, undefined, {});
assert.match(second.content[0].text, /second page/);
assert.equal(second.details.text, "second page", "a single-paragraph preview keeps its body");
assert.equal(second.structuredContent.offset, 20_000);
assert.equal(second.details.costCny, 0);
assert.equal(calls, 1);
assert.equal(charges.length, 1);
const aborted = new AbortController();
aborted.abort();
await assert.rejects(() => page.fetchPage(row.url, aborted.signal), { name: "AbortError" });
clock += 10 * 60_000;
await assert.rejects(() => page.fetchPage(row.url), LimitError, "expired cache requires quota");
assert.equal(calls, 1);
page.clearCache();
await assert.rejects(() => page.fetchPage(row.url), LimitError, "clearing cache never resets quota");

// Empty pages, malformed data, invalid URLs/encoding and oversized streams never enter caches or the fee ledger.
for (const payload of [null, {}, { results: {} }, { results: [null] },
  { results: [{ ...row, url: "file:///secret" }] }, { results: [{ ...row, authority: "3" }] }]) {
  const invalid = clientWith((async () => json(payload)) as typeof fetch, Date.now, 1);
  await assert.rejects(() => invalid.search("bad"), ApiError);
  assert.equal(invalid.stats().billed, 0);
  assert.equal(invalid.stats().dailyPending, 0);
}
for (const payload of [{}, { title: "T", content: 5 }, null]) {
  const invalid = clientWith((async () => json(payload)) as typeof fetch);
  await assert.rejects(() => invalid.fetchPage(row.url), ApiError);
  assert.equal(invalid.stats().billed, 0);
}
calls = 0;
const empty = clientWith((async () => { calls++; return json({ title: "Empty", content: "  " }); }) as typeof fetch, Date.now, 1);
assert.equal((await empty.fetchPage(row.url)).costCny, 0);
await empty.fetchPage(row.url);
assert.equal(calls, 2, "empty pages are not cached");
assert.equal(empty.stats().dailyBilled, 0);
for (const response of [new Response("not JSON"), new Response(new Uint8Array([0xff])),
  new Response("x".repeat(MAX_RESPONSE_BYTES + 1)),
  new Response("small", { headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) } }),
  new Response("x".repeat(MAX_RESPONSE_BYTES + 1), { status: 500 })]) {
  const invalid = clientWith((async () => response) as typeof fetch);
  await assert.rejects(() => invalid.search("bad"), ApiError);
  assert.equal(invalid.stats().billed, 0);
  assert.equal(invalid.stats().dailyPending, 0);
}
// A broken body's cleanup cannot hide the size diagnostic or hold the request open.
for (const headers of [undefined, { "content-length": String(MAX_RESPONSE_BYTES + 1) }]) {
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES + 1)); },
    cancel() { throw new Error("broken cancellation"); },
  }), { headers });
  await assert.rejects(() => responseText(response, new AbortController().signal), error =>
    error instanceof ApiError && /exceeds/.test(error.message));
}
console.log("web-search quota, pagination, response bounds and validation tests passed");

// Explicit configuration uses a service root and key without reading user files.
let observedAuth: string | undefined;
let observedUrl = "";
const configured = new SearchClient({
  apiKey: "test-key",
  baseUrl: "https://example.com",
  fetchImpl: (async (input, init) => {
    observedUrl = String(input);
    observedAuth = (init?.headers as Record<string, string>).Authorization;
    return json({ results: [row] });
  }) as typeof fetch,
});
await configured.search("explicit config");
assert.equal(observedUrl, "https://example.com/v1/tools/search");
assert.equal(observedAuth, "Bearer test-key");

// Text, preview and structured metadata must describe the same unescaped window.
for (const sample of [
  { raw: "Single paragraph", body: "Single paragraph", offset: 0, length: 200 },
  { raw: "First paragraph\n\nSecond paragraph", body: "First paragraph\n\nSecond paragraph", offset: 0, length: 200 },
  { raw: "\\# Heading\n\n" + "\\|".repeat(205), body: "# Heading\n\n" + "|".repeat(205), offset: 0, length: 200 },
  { raw: "\\# Heading\n\n" + "\\|".repeat(205), body: "# Heading\n\n" + "|".repeat(205), offset: 200, length: 200 },
  { raw: "\\|".repeat(40_100), body: "|".repeat(40_100), offset: 20_000, length: 20_000 },
  { raw: "\\# End", body: "# End", offset: 500, length: 200 },
  { raw: "\\# End", body: "# End", offset: 5, length: 200 },
  { raw: "", body: "", offset: 0, length: 200 },
]) {
  let tool: any;
  let command: any;
  let requests = 0;
  const fees: unknown[] = [];
  const notices: string[] = [];
  const messages: any[] = [];
  const ctx = { mode: "print", ui: { notify: (message: string) => notices.push(message) } };
  const client = clientWith((async () => {
    requests++;
    return json({ title: "Sample", content: sample.raw });
  }) as typeof fetch);
  webSearch({
    on() {}, registerTool: (registered: any) => { if (registered.name === "web_fetch") tool = registered; },
    registerCommand: (_name: string, registered: any) => { command = registered; },
    appendEntry: (_type: string, data: unknown) => fees.push(data),
    sendMessage: (message: unknown, options: unknown) => messages.push({ message, options }),
  } as any, client);
  const result = await tool.execute("sample", { url: row.url, offset: sample.offset, length: sample.length }, undefined, undefined, ctx);
  const offset = Math.min(sample.offset, sample.body.length);
  const window = sample.body.slice(offset, offset + sample.length);
  const end = offset + window.length;
  const truncated = end < sample.body.length;
  assert.equal(result.details.text, window);
  assert.equal(result.details.length, window.length);
  assert.deepEqual(result.structuredContent, {
    ok: true,
    url: row.url, title: "Sample", provider: "deepseek", text: window, total_chars: sample.body.length, offset,
    returned_chars: window.length, next_offset: truncated ? end : null, truncated,
  });
  const text = result.content[0].text;
  const rangeStart = window.length ? offset + 1 : offset;
  assert.ok(text.includes(`[${rangeStart}–${end} of ${sample.body.length} chars]`));
  assert.ok(text.includes("\n\n" + window));
  assert.equal(text.includes("[truncated:"), truncated);
  if (truncated) assert.ok(text.includes(`offset=${end}`));
  const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value };
  const preview = tool.renderResult(result, { expanded: true }, theme).render(96).join("\n");
  if (window) assert.ok(preview.includes(window.split("\n")[0].slice(0, 40)), "preview retains the first line");
  await command.handler(`fetch ${row.url}`, ctx);
  assert.equal(messages.length, 1, "Direct fetch must be visible in agent context");
  assert.equal(messages[0].options.triggerTurn, false, "Publishing does not automatically start an agent turn");
  const directBody = sample.body.slice(0, 40_000);
  const directHint = directBody.length < sample.body.length
    ? `\n\n\n[truncated: call web_fetch again with offset=${directBody.length} to continue]` : "";
  assert.equal(notices.at(-1), `Fetched page: Sample · DeepSeek\n${row.url}\n[${directBody.length ? 1 : 0}–${directBody.length} of ${sample.body.length} chars]\n\n${directBody}${directHint}`);
  assert.equal(requests, sample.body ? 1 : 2, "nonempty samples reuse the cached page");
  assert.equal(fees.length, sample.body ? 1 : 0, "paging and direct commands never duplicate a cached fee");
}
console.log("web-search explicit configuration and consistent fetch-window regressions passed");
