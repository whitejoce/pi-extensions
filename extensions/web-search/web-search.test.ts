/**
 * Tests for the web-search extension. Network-free: the API client is tested
 * against a stubbed fetchImpl, and rendering against a fake Theme.
 */
import assert from "node:assert/strict";
import webSearch from "../web-search.js";
import { validateToolArguments } from "@earendil-works/pi-ai";
import {
  ApiError,
  PRICE_PER_CALL_CNY,
  mirrorOf,
  pageIdentity,
  SearchCache,
  SearchClient,
  validateUrl,
  type SearchResult,
} from "./client.js";
import {
  buildSearchLines,
  cleanTroff,
  cleanUrl,
  fetchContent,
  relDate,
  scoreToken,
  searchContent,
  stripScheme,
  unescapeMd,
  type ThemeLike,
} from "./render.js";
import { describeNetworkError, parseRetryAfterMs } from "./transport.js";

const fakeTheme: ThemeLike = {
  fg: (_c: string, t: string) => t,
  bold: (t: string) => t,
};

const strip = (lines: string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));

const result = (over: Partial<SearchResult> = {}): SearchResult => ({
  rerank_score: 1.5,
  authority: 3,
  title: "exec(3) — Linux manual page",
  url: "https://man7.org/linux/man-pages/man3/exec.3.html",
  snippet: "execl, execlp, execle, execv, execvp, execvpe - execute a file",
  summary: "The exec() family of functions replaces the current process image with a new process image.",
  site_name: "man7.org",
  date: "2026-09-08T00:00:00Z",
  ...over,
});

/* ---------- URL validation ---------- */
try {


  assert.equal(validateUrl("https://example.com/a?b=1").hostname, "example.com");
  for (const bad of ["ftp://example.com", "https://user:pass@example.com", "not a url"]) {
    assert.throws(() => validateUrl(bad), ApiError, `expected rejection: ${bad}`);
  }
  assert.throws(() => validateUrl("https://" + "a".repeat(8192)), ApiError);
  console.log("ok URL validation");
} catch (e) {
  console.error("URL validation:", e);
  process.exitCode = 1;
}



/* ---------- client picks up credentials + friendly lastError ---------- */
try {
  const none = new SearchClient({ apiKey: "", fetchImpl: (async () => {
    throw new Error("unreachable");
  }) as typeof fetch });
  await assert.rejects(() => none.search("q", 5), (e: unknown) =>
    e instanceof ApiError && /web_search\.json|API key/i.test(e.message));
  console.log("ok client unconfigured error");
} catch (e) {
  console.error("client unconfigured error:", e);
  process.exitCode = 1;
}

/* ---------- mirror identity ---------- */
try {
  const dupTitle = result({ title: "exec(3) — Linux manual page", url: "https://michaelkerrisk.com/x/execle.3.html" });
  const srcView = result({ title: "File: exec.3 - File: exec.3", url: "https://sources.debian.org/src/manpages/man/man3/exec.3", site_name: "Debian" });
  const posix = result({ title: "exec(1p) — Arch manual pages", url: "https://man.archlinux.org/man/core/man-pages/exec.1p.en" });
  assert.equal(pageIdentity(dupTitle), "exec#3");
  assert.equal(pageIdentity(srcView), "exec#3");
  assert.equal(pageIdentity(posix), "exec#1p");
  const mirrors = mirrorOf([srcView, result(), dupTitle, posix]);
  assert.deepEqual(mirrors, [0, 1, 1, 0]);
  // hosts without an identity pattern never merge
  const a = result({ title: "Random blog", url: "https://blog.example.com/post" });
  const b = result({ title: "Another title", url: "https://news.example.com/post" });
  assert.deepEqual(mirrorOf([a, b]), [0, 0]);
  const sameHost = result({ title: "A different post", url: "https://blog.example.com/another" });
  assert.deepEqual(mirrorOf([a, sameHost]), [0, 0], "different pages on one host are not mirrors");
  assert.deepEqual(mirrorOf([a, { ...a, url: a.url + "#section" }]), [0, 1]);
  assert.deepEqual(mirrorOf([a, { ...a, url: a.url + "?id=2" }]), [0, 0], "query strings can change page identity");
  console.log("ok mirror identity");
} catch (e) {
  console.error("mirror identity:", e);
  process.exitCode = 1;
}

/* ---------- dates / url cleanup / troff / unescape ---------- */
try {
  const now = Date.parse("2026-10-13T12:00:00Z");
  assert.equal(relDate("2026-10-13T01:00:00Z", now), "今天");
  assert.equal(relDate("2026-10-12T00:00:00Z", now), "昨天");
  assert.equal(relDate("2026-10-10T00:00:00Z", now), "3天前");
  assert.equal(relDate("2026-10-01T00:00:00Z", now), "2周前");
  assert.equal(relDate("2026-01-15T00:00:00Z", now), "2026-01-15");
  assert.equal(relDate(null, now), "");

  assert.equal(cleanUrl("https://man7.org/x.html?source=post_page-----dd5a56743a65----"), "https://man7.org/x.html");
  assert.equal(cleanUrl("https://man7.org/x.html?id=1"), "https://man7.org/x.html?id=1");
  assert.equal(stripScheme("https://man7.org/x"), "man7.org/x");

  const troff = '.\\" Converted for Linux 1993 .TH exec 3 "Linux man-pages" .SH NAME execl, execlp \\- execute a file';
  const cleaned = cleanTroff(troff);
  assert.ok(!/\.TH|\.SH|\.\\"/.test(cleaned), `macros survive: ${cleaned}`);
  assert.ok(cleaned.includes("execl"));
  const plain = "The exec() family replaces the current process image.";
  assert.equal(cleanTroff(plain), plain); // untouched when not troff

  assert.equal(unescapeMd("\\# heading\\-\\|\\:"), "# heading-|:");
  assert.equal(scoreToken(2.1), "success");
  assert.equal(scoreToken(1.5), "warning");
  assert.equal(scoreToken(1.2), "error");
  console.log("ok dates/cleanup/text");
} catch (e) {
  console.error("dates/cleanup/text:", e);
  process.exitCode = 1;
}

/* ---------- cache ---------- */
try {
  let clock = 0;
  const cache = new SearchCache(1000, 2, () => clock);
  const v = { query: "q", count: 5, results: [result()], mirrors: [0], ms: 1, cached: false, costCny: 0.005 };
  cache.set("k1", v);
  clock = 500;
  assert.equal(cache.get("k1")?.query, "q");
  clock = 2000; // expired
  assert.equal(cache.get("k1"), undefined);
  cache.set("a", v);
  cache.set("b", v);
  cache.set("c", v); // evicts "a" at 3 > maxEntries 2
  clock = 2000;
  assert.equal(cache.get("a"), undefined);
  assert.notEqual(cache.get("c"), undefined);
  console.log("ok cache");
} catch (e) {
  console.error("cache:", e);
  process.exitCode = 1;
}

/* ---------- client with stubbed fetch ---------- */
const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function makeClient(responses: Response[], opts: { limit?: number } = {}) {
  let calls = 0;
  const seen: Array<{ path: string; auth?: string; body: unknown }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ path: String(input), auth: (init?.headers as Record<string, string>)?.Authorization, body: JSON.parse(String(init?.body)) });
    const res = responses[Math.min(calls, responses.length - 1)];
    calls++;
    return res.clone();
  }) as typeof fetch;
  const client = new SearchClient({
    apiKey: "sk-test",
    baseUrl: "https://api.example.com",
    dailyLimit: opts.limit ?? 0,
    fetchImpl,
    now: () => 0,
  });
  return { client, seen };
}

try {
  // success + cache: second identical query is free
  const ok = jsonResponse({ results: [result()] });
  const { client, seen } = makeClient([ok]);
  const first = await client.search("linux man exec", 5);
  assert.equal(first.cached, false);
  assert.equal(first.costCny, 0.005);
  const second = await client.search("linux man exec", 5);
  assert.equal(second.cached, true);
  assert.equal(second.costCny, 0, "cache hits carry no per-call charge");
  assert.equal(seen.length, 1, "cache must avoid the network");
  assert.equal(seen[0].auth, "Bearer sk-test");
  assert.equal((seen[0].body as { count: number }).count, 5);
  assert.equal(client.stats().billed, 1);
  assert.equal(client.stats().cacheHits, 1);
  assert.ok(!JSON.stringify(first).includes("sk-test"), "key must not leak into results");
  console.log("ok client search+cache");
} catch (e) {
  console.error("client search+cache:", e);
  process.exitCode = 1;
}

try {
  // 429 then success retries; 402 does not retry and maps to a friendly message
  const { client } = makeClient([jsonResponse({ error: { message: "rate" } }, 429), jsonResponse({ results: [result()] })]);
  const det = await client.search("retry me", 3);
  assert.equal(det.results.length, 1);
  assert.equal(client.stats().retries, 1);

  const { client: fail } = makeClient([jsonResponse({ error: { message: "insufficient" } }, 402)]);
  await assert.rejects(() => fail.search("nope", 5), (e: unknown) => e instanceof ApiError && /balance/i.test(e.message));
  assert.equal(fail.stats().billed, 0, "failures are not billed");
  console.log("ok client retry/402");
} catch (e) {
  console.error("client retry/402:", e);
  process.exitCode = 1;
}

try {
  // empty results are not billed and not cached
  const { client } = makeClient([jsonResponse({ results: [] })]);
  const det = await client.search("qwzzxxplmq", 5);
  assert.equal(det.results.length, 0);
  assert.equal(client.stats().billed, 0);
  console.log("ok client empty (not billed)");
} catch (e) {
  console.error("client empty:", e);
  process.exitCode = 1;
}

try {
  // daily limit gates further calls
  const { client } = makeClient([jsonResponse({ results: [result()] })], { limit: 1 });
  await client.search("one", 5);
  await assert.rejects(() => client.search("two", 5), (e: unknown) => /daily limit/i.test((e as Error).message));
  console.log("ok daily limit");
} catch (e) {
  console.error("daily limit:", e);
  process.exitCode = 1;
}

try {
  // fetchPage validates before hitting the network and bills on success
  const { client, seen } = makeClient([jsonResponse({ title: "T", content: "# \\# hi" })]);
  const page = await client.fetchPage("https://example.com/a");
  assert.equal(page.title, "T");
  assert.equal(client.stats().billed, 1);
  assert.equal(seen[0].path, "https://api.example.com/v1/tools/fetch");
  await assert.rejects(() => client.fetchPage("ftp://x"), ApiError);
  console.log("ok client fetchPage");
} catch (e) {
  console.error("client fetchPage:", e);
  process.exitCode = 1;
}

/* ---------- model-facing content ---------- */
try {
  const details = {
    query: "linux man exec",
    count: 5,
    results: [result(), result({ title: "File: exec.3", url: "https://d.org/x", site_name: "Debian" })],
    mirrors: [0, 1],
    ms: 12,
    cached: false,
    costCny: 0.005,
  };
  const text = searchContent(details);
  assert.ok(text.includes("[1.50/3] exec(3) — Linux manual page — man7.org · 2026-09-08"));
  assert.ok(text.includes("(mirror of #1)"));
  assert.ok(text.includes("https://d.org/x"));
  assert.ok(text.includes("[same content as #1; summary omitted]"));
  assert.equal(text.split("The exec() family").length - 1, 1, "mirror entry omits repeated summary");
  assert.ok(text.includes("web_fetch(url)"));

  const empty = searchContent({ ...details, results: [] });
  assert.ok(empty.includes("no results"));
  console.log("ok searchContent");
} catch (e) {
  console.error("searchContent:", e);
  process.exitCode = 1;
}

try {
  const page = { title: "T", content: "x".repeat(50) };
  const first = fetchContent(page, "https://e.com", 0, 20);
  assert.ok(firstPageMarkers(first, 20, 50));
  const cont = fetchContent(page, "https://e.com", 20, 20);
  assert.ok(/offset=40/.test(cont), "continuation hint with next offset");
  assert.ok(cont.slice(0, 200).includes("21–40"));
  function firstPageMarkers(s: string, len: number, total: number): boolean {
    return s.includes(`[1–${len} of ${total} chars]`);
  }
  console.log("ok fetchContent paging");
} catch (e) {
  console.error("fetchContent paging:", e);
  process.exitCode = 1;
}

/* ---------- transcript rendering ---------- */
try {
  const details = {
    query: "linux man exec",
    count: 5,
    results: [result({ rerank_score: 2.3, authority: 4 }), result({ rerank_score: 1.4, authority: 2 })],
    mirrors: [0, 0],
    ms: 430,
    cached: false,
    costCny: 0.005,
  };
  const collapsed = strip(buildSearchLines(details, fakeTheme, {})(96));
  assert.ok(collapsed[0].startsWith("┌─ 2 条 · 相关度 1.4–2.3 · 权威 2–4 · ¥0.005 · 0.4s"));
  assert.ok(collapsed[1].includes("1. 2.3 ¶4"), "collapsed badge format");
  assert.ok(collapsed[3].includes("1.4 ¶2"));
  assert.ok(collapsed.at(-1)!.startsWith("└"));

  const expanded = strip(buildSearchLines(details, fakeTheme, { expanded: true })(96));
  assert.equal(expanded.filter((l) => l === "│").length, 1, "one blank separator between two results");
  assert.ok(expanded.some((l) => l.includes("相关 2.30/3 · 权威 4/4 · man7.org · 2026-09-08")));
  assert.ok(expanded.some((l) => l.includes("   ┄ ")), "summary gutter");
  assert.ok(expanded.some((l) => l.startsWith("│    man7.org/")), "scheme-less url");

  const emptyBox = strip(buildSearchLines({ ...details, results: [], mirrors: [] }, fakeTheme, { expanded: true })(96));
  assert.ok(emptyBox.some((l) => l.includes("无结果。建议：")));
  assert.ok(emptyBox.every((l) => !l.includes("不计费")), "empty-result UI does not promise unknown provider billing");
  const cachedBox = strip(buildSearchLines({ ...details, cached: true, ms: 0, costCny: 0.005 }, fakeTheme, {})(96));
  assert.ok(cachedBox[0].includes("¥0.000 · cached"));
  for (const expanded of [false, true]) {
    const one = buildSearchLines({ ...details, provider: "deepseek", providers: ["deepseek"] }, fakeTheme, { expanded })(120);
    assert.match(one[0], /┌─ DeepSeek · 2 条/);
    const mixed = { ...details, provider: "deepseek+anysearch", providers: ["deepseek", "anysearch"],
      results: [result({ providers: ["deepseek"] }), result({ providers: ["deepseek", "anysearch"] })] };
    const lines = buildSearchLines(mixed, fakeTheme, { expanded })(140);
    assert.match(lines[0], /┌─ DeepSeek \+ AnySearch · 2 条/);
    assert.ok(lines.slice(1).some(l => l.includes("[DeepSeek] [AnySearch]")), "Merged rows retain both source badges");
    const partial = buildSearchLines({ ...mixed, providers: ["anysearch"], results: [result({ providers: ["anysearch"] })] }, fakeTheme, { expanded })(120);
    assert.match(partial[0], /┌─ AnySearch · 1 条/); assert.doesNotMatch(partial[0], /DeepSeek/);
  }
  const colored = { fg: (color: string, value: string) => `<${color}>${value}</${color}>`, bold: (value: string) => value };
  const coloredMixed = { ...details, providers: ["deepseek", "anysearch"],
    results: [result({ providers: ["deepseek"] }), result({ providers: ["deepseek", "anysearch"] })] };
  const colorLines = buildSearchLines(coloredMixed, colored, {})(140).join("\n");
  assert.match(colorLines, /<accent>DeepSeek<\/accent><muted> \+ <\/muted><warning>AnySearch<\/warning>/);
  assert.match(colorLines, /<accent>\[DeepSeek\]<\/accent><muted> <\/muted><warning>\[AnySearch\]<\/warning>/);
  const anyOnly = buildSearchLines({ ...details, provider: "anysearch",
    results: [result({ rerank_score: null, authority: null })] }, fakeTheme, {})(120).join("\n");
  assert.match(anyOnly, /AnySearch · 1 条/);
  assert.doesNotMatch(anyOnly, /N\/A|相关度|权威/);
  console.log("ok rendering");
} catch (e) {
  console.error("rendering:", e);
  process.exitCode = 1;
}

/* ---------- cancellation and Pi tool/command lifecycle (all requests stubbed) ---------- */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const testClient = (fetchImpl: typeof fetch) => new SearchClient({
  apiKey: "test-key", baseUrl: "https://test.invalid", dailyLimit: 0, fetchImpl,
});
function toolsWith(client: SearchClient) {
  const charges: any[] = [];
  const tools = new Map<string, any>();
  const events = new Map<string, (...args: any[]) => unknown>();
  let command: any;
  webSearch({
    appendEntry: (type: string, data: any) => charges.push({ type, data }),
    sendMessage() {},
    on: (name: string, handler: any) => events.set(name, handler),
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (_name: string, value: any) => { command = value; },
  } as any, client);
  const notices: string[] = [];
  const ctx = { mode: "print", ui: { notify: (message: string) => notices.push(message), custom() { throw new Error("No custom UI in print mode"); } } };
  return { tools, events, command, ctx, notices, charges };
}

try {
  let calls = 0;
  const client = testClient((async () => { calls++; return jsonResponse({ results: [result()] }); }) as typeof fetch);
  await client.search("cached");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => client.search("cached", 5, controller.signal), { name: "AbortError" });
  await assert.rejects(() => client.fetchPage("https://example.com", controller.signal), { name: "AbortError" });
  assert.equal(calls, 1);
  assert.equal(client.stats().cacheHits, 0, "aborted calls do not claim a cached result");
  console.log("ok pre-aborted calls including cache hits");
} catch (e) { console.error("pre-aborted calls:", e); process.exitCode = 1; }

for (const name of ["web_search", "web_fetch"]) {
  for (const cancel of ["tool", "shutdown", "start"] as const) {
    try {
      const entered = deferred();
      let calls = 0;
      const client = testClient((async (_input, init) => {
        calls++;
        return new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
          entered.resolve();
        });
      }) as typeof fetch);
      const h = toolsWith(client);
      const controller = new AbortController();
      const params = name === "web_search" ? { query: "cancel" } : { url: "https://example.com" };
      const pending = h.tools.get(name).execute("cancel", params, controller.signal);
      const rejected = assert.rejects(pending, { name: "AbortError" });
      await entered.promise;
      if (cancel === "tool") controller.abort();
      else h.events.get(cancel === "shutdown" ? "session_shutdown" : "session_start")!();
      await rejected;
      assert.equal(calls, 1);
      assert.equal(client.stats().retries, 0);
      assert.equal(client.stats().billed, 0);
    } catch (e) { console.error(name + " " + cancel + " cancellation:", e); process.exitCode = 1; }
  }
}
console.log("ok tool/session request cancellation");

try {
  const entered = deferred();
  let calls = 0;
  const client = testClient((async () => {
    calls++;
    if (calls === 1) return new Response(new ReadableStream({
      pull() { entered.resolve(); },
    }));
    return jsonResponse({ results: [result()] });
  }) as typeof fetch);
  const controller = new AbortController();
  const pending = client.search("body", 5, controller.signal);
  await entered.promise;
  try { controller.abort(); } catch { /* abort listeners may surface the stream cancellation */ }
  let abortedError: unknown;
  try { await pending; }
  catch (error) { abortedError = error; }
  assert.equal((abortedError as Error | undefined)?.name, "AbortError");
  assert.equal(client.stats().billed, 0);
  await client.search("body");
  assert.equal(calls, 2, "late body completion did not fill the cache");
  console.log("ok cancellation while reading response body");
} catch (e) { console.error("response-body cancellation:", e); process.exitCode = 1; }

try {
  const entered = deferred();
  let calls = 0;
  const client = testClient((async () => {
    calls++;
    if (calls === 1) return new Response(new ReadableStream({ pull() { entered.resolve(); } }));
    return jsonResponse({ title: "Page", content: "page" });
  }) as typeof fetch);
  const controller = new AbortController();
  const pending = client.fetchPage("https://example.com/body", controller.signal);
  await entered.promise;
  controller.abort();
  let abortedError: unknown;
  try { await pending; }
  catch (error) { abortedError = error; }
  assert.equal((abortedError as Error | undefined)?.name, "AbortError");
  assert.equal(client.stats().billed, 0);
  await client.fetchPage("https://example.com/body");
  assert.equal(calls, 2, "cancelled page body did not enter the cache");
  console.log("ok fetch cancellation while reading response body");
} catch (e) { console.error("fetch response-body cancellation:", e); process.exitCode = 1; }

try {
  const controller = new AbortController();
  let calls = 0;
  const client = testClient((async () => {
    calls++;
    setImmediate(() => controller.abort());
    return new Response("rate limited", { status: 429 });
  }) as typeof fetch);
  await assert.rejects(() => client.search("backoff", 5, controller.signal), { name: "AbortError" });
  assert.equal(calls, 1);
  assert.equal(client.stats().retries, 0, "an interrupted wait is not another request");
  console.log("ok abortable retry backoff");
} catch (e) { console.error("retry-backoff cancellation:", e); process.exitCode = 1; }

try {
  let calls = 0;
  const client = testClient((async () => {
    calls++;
    return jsonResponse({ results: [result()], title: "Page", content: "page content" });
  }) as typeof fetch);
  const h = toolsWith(client);
  await h.command.handler("query", h.ctx);
  assert.equal(h.charges.length, 1);
  assert.equal(h.charges[0].data.currency, "CNY");
  assert.equal(h.charges[0].data.amount, PRICE_PER_CALL_CNY);
  await h.command.handler("query", h.ctx);
  assert.equal(h.charges.length, 1, "cache hits do not duplicate service fees");
  h.events.get("session_start")!();
  await h.command.handler("fetch 1", h.ctx);
  assert.match(h.notices.at(-1)!, /没有第 1 条结果/);
  assert.equal(calls, 1);
  await h.command.handler("query", h.ctx);
  assert.equal(calls, 2, "session start discards cached searches");
  assert.equal(client.stats().billed, 2, "billing counters remain process-wide");
  await h.command.handler("fetch https://example.com", h.ctx);
  assert.equal(h.charges.length, 3, "search and direct fetch share one fee ledger");
  assert.match(h.notices.at(-1)!, /page content/);
  console.log("ok session cache and print-mode fetch");
} catch (e) { console.error("session cache/command fetch:", e); process.exitCode = 1; }

try {
  const entered = deferred();
  const client = testClient((async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
    entered.resolve();
  })) as typeof fetch);
  const h = toolsWith(client);
  const pending = h.command.handler("pending query", h.ctx);
  await entered.promise;
  h.events.get("session_shutdown")!();
  await pending;
  assert.deepEqual(h.notices, [], "retired commands cannot notify the next session");
  console.log("ok command shutdown cancellation");
} catch (e) { console.error("command shutdown:", e); process.exitCode = 1; }

try {
  let calls = 0;
  const body = "中文\\literal\n".repeat(60);
  const h = toolsWith(testClient((async () => {
    calls++;
    return jsonResponse({ title: "Page", content: body, results: [result({ summary: "s".repeat(650) })] });
  }) as typeof fetch));
  const tool = h.tools.get("web_fetch");
  let offset = 0;
  let reconstructed = "";
  for (;;) {
    const returned = await tool.execute("page", { url: "https://example.com", offset, length: 200 }, undefined, undefined, h.ctx);
    const value = returned.structuredContent;
    validateToolArguments({ name: "fetch-result", description: "contract", parameters: tool.outputSchema },
      { type: "toolCall", id: "validate", name: "fetch-result", arguments: value });
    assert.equal(value.text.length, value.returned_chars);
    assert.equal(value.offset, offset);
    assert.ok(returned.content[0].text.includes(value.text));
    reconstructed += value.text;
    if (value.next_offset === null) { assert.equal(value.truncated, false); break; }
    assert.equal(value.next_offset, offset + value.returned_chars);
    offset = value.next_offset;
  }
  assert.equal(reconstructed, body, "structured pages preserve all normalized body content");
  assert.equal(calls, 1, "continuation reads reuse the cached page");
  const eof = (await tool.execute("eof", { url: "https://example.com", offset: body.length + 1 }, undefined, undefined, h.ctx)).structuredContent;
  assert.equal(eof.text, "");
  assert.equal(eof.returned_chars, 0);
  assert.equal(eof.next_offset, null);
  const search = await h.tools.get("web_search").execute("search", { query: "contract" }, undefined, undefined, h.ctx);
  assert.equal(search.structuredContent.provider, "deepseek");
  assert.equal(search.structuredContent.providers, undefined);
  assert.equal(search.structuredContent.results[0].providers, undefined);
  assert.match(search.content[0].text, /summary truncated/);
  assert.doesNotMatch(search.content[0].text, /high quality|highly authoritative/);
  assert.equal(search.structuredContent.results[0].summary.length, 650, "programmatic DeepSeek summaries remain complete");
  console.log("ok structured page body, continuation, EOF and search provenance");
} catch (e) { console.error("structured tool contracts:", e); process.exitCode = 1; }

/* ---------- transport Retry-After & network cause unwrapping ---------- */
try {
  assert.equal(parseRetryAfterMs(null), undefined);
  assert.equal(parseRetryAfterMs("2"), 2000);
  assert.equal(parseRetryAfterMs("999"), 15_000, "Retry-After is clamped to 15s cap");
  const now = Date.parse("2026-12-08T12:00:00Z");
  assert.equal(parseRetryAfterMs("Tue, 08 Dec 2026 12:00:03 GMT", now), 3000);
  assert.equal(parseRetryAfterMs("Tue, 08 Dec 2026 11:59:50 GMT", now), 0);
  assert.equal(parseRetryAfterMs("invalid-date", now), undefined);

  const ipv6Noise = Object.assign(new Error("connect ENETUNREACH ::1"), { code: "ENETUNREACH", address: "::1" });
  const ipv4Real = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED", address: "127.0.0.1" });
  const agg = new AggregateError([ipv6Noise, ipv4Real], "");
  const wrapped = new Error("fetch failed", { cause: agg });
  const summary = describeNetworkError(wrapped);
  assert.match(summary, /fetch failed \(.*ECONNREFUSED/);
  assert.doesNotMatch(summary, /ENETUNREACH/, "IPv6 ENETUNREACH noise is filtered when an actionable error exists");
  assert.equal(describeNetworkError(new Error("plain boom")), "plain boom");
  console.log("ok transport Retry-After and cause unwrapping");
} catch (e) { console.error("transport helpers:", e); process.exitCode = 1; }

if (!process.exitCode) console.log("web-search: all tests passed (including cancellation regressions)");
