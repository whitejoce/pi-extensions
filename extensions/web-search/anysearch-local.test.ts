import assert from "node:assert/strict";
import webSearch from "../web-search.js";
import { SearchClient } from "./client.js";

// Explicit synthetic configuration and HTTP; verify provider content and shared tool windows.
const config = { provider: "anysearch" as const, apiKey: "test-local-only", baseUrl: "https://api.anysearch.com" };
let calls = 0;
const body = "\\# Heading\n\n" + String.raw`Regex \d+\.\d+` + "\n" + "\\|".repeat(450);
const client = new SearchClient({ ...config,
  dailyLimit: 2, fetchImpl: async (url, init) => {
    calls++;
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test-local-only");
    assert.equal(init?.redirect, "error");
    if (String(url).endsWith("/search")) {
      assert.equal(String(url), "https://api.anysearch.com/v1/search");
      return Response.json({ code: 0, data: { results: [{ title: "Example", url: "https://example.com/page", snippet: "First paragraph" }] } });
    }
    assert.equal(String(url), "https://api.anysearch.com/v1/extract");
    assert.deepEqual(JSON.parse(String(init?.body)), { url: "https://example.com/page" });
    return Response.json({ code: 0, data: { title: "Page", content: body } });
  } });
const tools = new Map<string, any>();
const entries: unknown[] = [];
let command: any;
webSearch({ on() {}, registerTool: (tool: any) => tools.set(tool.name, tool),
  registerCommand: (_name: string, value: any) => { command = value; },
  appendEntry: (_type: string, value: unknown) => entries.push(value) } as any, client);
const notices: string[] = [];
const ctx = { mode: "rpc", ui: { notify: (message: string) => notices.push(message) } };
const search = await tools.get("web_search").execute("search", { query: "offline example" }, undefined, undefined, ctx);
assert.equal(search.isError, undefined);
assert.equal(search.structuredContent.results[0].authority, null);
assert.doesNotMatch(search.content[0].text, /N\/A|score\/authority/);
assert.equal(search.details.costCny, null);

const first = await tools.get("web_fetch").execute("first", { url: "https://example.com/page", length: 200 }, undefined, undefined, ctx);
assert.equal(first.details.text, body.slice(0, 200));
assert.equal(first.details.costCny, null, "the shared window keeps unknown cost, never coerces it to zero");
assert.equal(first.structuredContent.total_chars, body.length);
assert.equal(first.structuredContent.offset, 0);
assert.equal(first.structuredContent.truncated, true);
const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
const preview = tools.get("web_fetch").renderResult(first, { expanded: true }, theme).render(96).join("\n");
assert.match(preview, /cost unknown/);
assert.match(preview, /# Heading/);
const second = await tools.get("web_fetch").execute("next", { url: "https://example.com/page", offset: 200, length: 200 }, undefined, undefined, ctx);
assert.equal(second.details.text, body.slice(200, 400));
assert.equal(second.details.costCny, 0, "local continuation uses the cached page");
assert.equal(second.structuredContent.offset, 200);
const eof = await tools.get("web_fetch").execute("eof", { url: "https://example.com/page", offset: 9999 }, undefined, undefined, ctx);
assert.equal(eof.details.text, "");
assert.equal(eof.structuredContent.offset, body.length);
assert.equal(eof.structuredContent.truncated, false);
assert.equal(calls, 2);
assert.equal(client.stats().dailyBilled, 2);
assert.equal(client.stats().estimatedCostCny, null);
assert.deepEqual(entries, [], "unknown AnySearch prices create no service expense");
await command.handler("status", ctx);
assert.match(notices.at(-1)!, /anysearch.*cost unknown.*Fixed.*AnySearch/);
console.log("local AnySearch explicit configuration, tool schema, pagination, preview, cache and unknown-cost tests passed");
