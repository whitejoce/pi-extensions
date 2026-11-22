import assert from "node:assert/strict";
import { SearchClient } from "./client.js";
import { fixtureRepository, type FixtureOptions } from "./test-fixtures.js";
import { anysearch, anySearchResults, anyFetchResult } from "./providers/anysearch.js";
import { ApiError } from "./response.js";
import { buildSearchLines, buildFetchLines, searchContent } from "./render.js";

const anyOptions = { provider: "anysearch" as const, apiKey: "test-any-key" };
const choose = (options: FixtureOptions = {}) => new SearchClient({ configuration: fixtureRepository(options).load() });
assert.equal(choose({ anysearchKey: "test-any" }).provider, "anysearch");
assert.equal(choose({ deepseekKey: "test-deep" }).provider, "deepseek");
assert.equal(choose({ deepseekKey: "test-deep", anysearchKey: "test-any" }).provider, "deepseek");
assert.equal(choose({ provider: "auto", deepseekKey: "test-deep" }).providerMode, "auto");
const authDeep = choose({ anysearchKey: "test-any", readPiCredential: () => ({ type: "api_key", key: "test-auth" }) });
assert.equal(authDeep.provider, "deepseek", "explicit Pi API-key reference wins Auto priority");
assert.match(authDeep.selectionReason, /auto: deepseek/);
assert.equal(choose({ anysearchKey: "test-any", deepseekKey: "  " }).provider, "anysearch", "Auto selects the first usable configured provider");
const corruptAuth = choose({ anysearchKey: "test-any", readPiCredential: () => { throw new Error("unreadable credential store"); } });
assert.equal(corruptAuth.provider, "anysearch");
assert.match(choose({}).stats().lastError!, /No search API key/);
assert.equal(choose({ provider: "anysearch", deepseekKey: "test-deep" }).provider, "unavailable", "explicit mode never switches to another provider");
assert.equal(choose({ provider: "deepseek", anysearchKey: "test-any" }).provider, "unavailable");
assert.equal(choose({ provider: "anysearch", deepseekKey: "test-deep", anysearchKey: "test-any" }).provider, "anysearch");
const calls: { url: string; body: unknown; authorization: string | null }[] = [];
const fetchImpl: typeof fetch = async (input, init) => {
  calls.push({ url: String(input), body: JSON.parse(String(init?.body)), authorization: new Headers(init?.headers).get("Authorization") });
  assert.equal(init?.redirect, "error");
  return Response.json({ code: 0, data: String(input).endsWith("/search")
    ? { results: [{ title: "Example", url: "https://example.com", snippet: "Test summary" }] }
    : { title: "Example", content: "Full text" } });
};

// An explicit AnySearch route cannot borrow a DeepSeek key or endpoint.
const noFallback = choose({ provider: "anysearch", deepseekKey: "private-deep-key", deepseekBaseUrl: "https://deep.example" });
assert.equal(noFallback.provider, "unavailable");
assert.equal(noFallback.baseUrl, "");
const client = new SearchClient({ ...anyOptions, fetchImpl, dailyLimit: 2 });
assert.equal(client.provider, "anysearch");
assert.equal(client.stats().estimatedCostCny, null);
let charges = 0;
client.onCharge(() => { charges++; });
const result = await client.search("example", 3);
assert.equal(calls[0].url, "https://api.anysearch.com/v1/search");
assert.deepEqual(calls[0].body, { query: "example", max_results: 3, format: "json" });
assert.equal(calls[0].authorization, "Bearer test-any-key");
assert.equal(result.results[0].rerank_score, null);
assert.equal(result.results[0].authority, null);
assert.equal(result.costCny, null);
assert.doesNotMatch(searchContent(result), /N\/A|score\/authority/);
const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s };
for (const expanded of [false, true]) {
  const lines = buildSearchLines(result, theme, { expanded })(96).join("\n");
  assert.match(lines, /cost unknown/);
  assert.doesNotMatch(lines, /N\/A|相关度|权威/);
}
assert.equal((await client.search("example", 3)).cached, true);
assert.equal(calls.length, 1);
const page = await client.fetchPage("https://example.com");
assert.equal(calls[1].url, "https://api.anysearch.com/v1/extract");
assert.deepEqual(calls[1].body, { url: "https://example.com" });
assert.equal(page.content, "Full text");
assert.equal(page.costCny, null);
assert.match(buildFetchLines({ ...page, url: "https://example.com", totalChars: 9, offset: 0, length: 9, text: page.content }, theme)(96).join("\n"), /cost unknown/);
assert.equal((await client.fetchPage("https://example.com")).costCny, 0);
assert.equal(charges, 0, "unknown price must not generate fictional CNY expenses");
await assert.rejects(client.search("over limit"), /daily limit/);
assert.equal(client.stats().dailyPending, 0);

const missing = new SearchClient({ provider: "anysearch", apiKey: "", fetchImpl });
await assert.rejects(missing.search("test"), /no AnySearch API key/);
assert.match(choose({ provider: "typo" }).stats().lastError!, /routing/);
assert.match(choose({ provider: "anysearch", anysearchBaseUrl: "http://example.com" }).stats().lastError!, /HTTPS/);
assert.match(choose({ provider: "anysearch", anysearchBaseUrl: "https://user:secret@example.com" }).stats().lastError!, /embedded credentials/);
await assert.rejects(client.search("invalid", 11), /integer from 1 to 10/);

for (const status of [401, 402, 403, 429, 502]) {
  const failed = new SearchClient({ ...anyOptions, fetchImpl: async () => Response.json({ message: "password=SENSITIVE api_key=SENSITIVE" }, { status }) });
  await assert.rejects(failed.search("fail"), e => e instanceof Error && e.message.includes(String(status)) && !e.message.includes("SENSITIVE"));
  assert.equal(failed.stats().dailyPending, 0);
  assert.equal(failed.stats().billed, 0);
  assert.ok(!failed.stats().lastError?.includes("SENSITIVE"));
}
const businessError = new SearchClient({ ...anyOptions, fetchImpl: async () => Response.json({ code: -1, message: "SENSITIVE", data: {} }) });
await assert.rejects(businessError.search("fail"), /Invalid AnySearch success response/);
assert.match(businessError.stats().lastError!, /Invalid AnySearch success response/);
assert.ok(!businessError.stats().lastError!.includes("SENSITIVE"));

// Documented JSON request_id is preserved, but the sensitive message is never exposed.
const requestId = "5a3f8c27-1e64-4b90-a752-6d9e2f41c083";
const httpError = anysearch.httpError(402, JSON.stringify({ code: -1, request_id: requestId,
  message: "username=SENSITIVE password=SENSITIVE api_key=SENSITIVE" }), new Headers());
assert.equal(httpError.requestId, requestId);
assert.ok(!httpError.message.includes("SENSITIVE"));
assert.equal(anysearch.httpError(402, '{"request_id":"SENSITIVE"}', new Headers()).requestId, undefined);
assert.equal(anysearch.httpError(401, "not JSON", new Headers({ "x-request-id": requestId })).requestId, requestId);
assert.throws(() => anySearchResults({ code: -1, message: "SENSITIVE", request_id: requestId }),
  error => error instanceof ApiError && error.requestId === requestId && !error.message.includes("SENSITIVE"));

// A successful HTTP/JSON response must not erase errors until provider parsing succeeds.
let responseBody: unknown = { code: 0, data: { results: [{ title: "valid", url: "https://example.com" }] } };
const diagnostic = new SearchClient({ ...anyOptions, fetchImpl: async () => Response.json(responseBody) });
await diagnostic.search("valid");
responseBody = { code: 0, data: { results: "invalid" } };
await assert.rejects(diagnostic.search("bad schema"), /Invalid AnySearch results/);
assert.match(diagnostic.stats().lastError!, /Invalid AnySearch results/);
responseBody = { code: 0, data: { title: "missing content" } };
await assert.rejects(diagnostic.fetchPage("https://example.com/bad"), /Invalid web-fetch/);
assert.match(diagnostic.stats().lastError!, /Invalid web-fetch/);
assert.equal(diagnostic.stats().dailyPending, 0);
assert.equal(diagnostic.stats().dailyBilled, 1);
responseBody = { code: 0, data: { title: "valid", content: "page" } };
await diagnostic.fetchPage("https://example.com/good");
assert.equal(diagnostic.stats().lastError, null);
const empty = new SearchClient({ ...anyOptions, fetchImpl: async () => Response.json({ code: 0, data: { results: [] } }) });
assert.deepEqual((await empty.search("empty")).results, []);
assert.equal(empty.stats().billed, 0);
const cancelled = new AbortController();
cancelled.abort();
await assert.rejects(client.search("cancel", 1, cancelled.signal));
await assert.rejects(client.fetchPage("https://example.com", cancelled.signal));

let begin!: () => void;
const started = new Promise<void>(resolve => { begin = resolve; });
let attempts = 0;
const slow = new SearchClient({ ...anyOptions, fetchImpl: async (_url, init) => {
  attempts++;
  begin();
  return new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });
} });
const inFlight = new AbortController();
const pending = slow.search("cancel in flight", 1, inFlight.signal);
const rejection = assert.rejects(pending);
await started;
inFlight.abort();
await rejection;
assert.equal(attempts, 1, "cancelled network requests must not retry");
assert.equal(slow.stats().dailyPending, 0);
assert.equal(slow.stats().billed, 0);

let release!: (response: Response) => void;
const singleSlot = new SearchClient({ ...anyOptions, dailyLimit: 1,
  fetchImpl: async () => new Promise<Response>(resolve => { release = resolve; }) });
const first = singleSlot.search("first");
await assert.rejects(singleSlot.search("second"), /daily limit/);
release(Response.json({ code: 0, data: { results: [{ title: "one", url: "https://example.com" }] } }));
await first;
assert.equal(singleSlot.stats().dailyPending, 0);
assert.equal(singleSlot.stats().dailyBilled, 1);

assert.throws(() => anySearchResults({ code: 0, data: { results: [{ title: "x", url: "javascript:alert(1)" }] } }), /Invalid URL/);
assert.throws(() => anySearchResults({ code: 0, data: { results: [{ title: "x", url: "https://example.com", snippet: 3 }] } }), /Invalid AnySearch/);
assert.throws(() => anyFetchResult({ code: 0, data: { title: "x" } }), /Invalid web-fetch/);
const noSnippet = anySearchResults({ code: 0, data: { results: [{ title: "", url: "https://example.com", content: "x".repeat(1000) }] } })[0];
assert.equal(noSnippet.summary.length, 600);
assert.equal(noSnippet.summary_truncated, true);
assert.equal(noSnippet.title, "(untitled)");

// Default route and accounting stay backward compatible.
const deep = new SearchClient({ apiKey: "test-deep", fetchImpl: async (url, init) => {
  assert.equal(String(url), "https://api.deepseek.com/v1/tools/search");
  assert.deepEqual(JSON.parse(String(init?.body)), { query: "deep", count: 5, need_content: false });
  return Response.json({ results: [{ title: "Deep", url: "https://example.com", snippet: "x", summary: "x", rerank_score: 2, authority: 3 }] });
} });
let amount = 0;
deep.onCharge(c => { amount += c.amountCny; });
assert.equal((await deep.search("deep")).costCny, 0.005);
assert.equal(amount, 0.005);
assert.equal((await deep.search("deep")).costCny, 0);
let failedDeepCalls = 0;
const autoFailure = new SearchClient({ configuration: fixtureRepository({ deepseekKey: "test-deep", anysearchKey: "test-any" }).load(),
  fetchImpl: async url => {
    failedDeepCalls++;
    assert.equal(String(url), "https://api.deepseek.com/v1/tools/search");
    return Response.json({ error: { message: "invalid test key" } }, { status: 401 });
  } });
await assert.rejects(autoFailure.search("failure"), /401/);
assert.equal(failedDeepCalls, 1, "auto selection is not runtime failover to another service");
console.log("DeepSeek/AnySearch routing, credentials, parsing, rendering, cache, quota, errors and accounting passed");
